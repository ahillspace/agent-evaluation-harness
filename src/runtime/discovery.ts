import { mkdir } from "node:fs/promises";
import type { HarnessInfo } from "../contracts.js";
import type { ProcessResult, ProcessSupervisor } from "./process-supervisor.js";
import { record } from "./harness.js";
import { HARNESS_LABELS, isOpenCodeModel } from "../contracts/harnesses.js";

function completed(result: ProcessResult) {
  return (
    result.exitCode === 0 &&
    !result.timedOut &&
    !result.outputLimited &&
    !result.invalidOutput &&
    !result.interrupted
  );
}

type LocalHarness = "codex" | "claude" | "opencode";
const minimumVersions = { claude: [2, 1, 248], opencode: [2, 3, 2] } as const;

function meetsMinimumVersion(output: string, minimum: readonly number[]) {
  const match = output.match(
    /(?:^|\s)v?(\d+)\.(\d+)\.(\d+)(-[0-9a-z.-]+)?(?:\+[0-9a-z.-]+)?(?=\s|$)/i,
  );
  if (!match) return false;
  for (const [index, required] of minimum.entries()) {
    const actual = Number(match[index + 1]);
    if (actual !== required) return actual > required;
  }
  // At the exact floor, a prerelease sorts below stable. Build metadata is immaterial.
  return !match[4];
}

export async function probeHarnessVersion(
  supervisor: ProcessSupervisor,
  harness: LocalHarness,
  cwd: string,
  signal?: AbortSignal,
): Promise<Pick<HarnessInfo, "version" | "error">> {
  await mkdir(cwd, { recursive: true });
  signal?.throwIfAborted();
  const result = await supervisor.run({
    executable: harness,
    args: ["--version"],
    cwd,
    processLimit: 3,
    timeoutMs: 15_000,
    signal,
  });
  signal?.throwIfAborted();
  if (!completed(result))
    return { error: "The installed harness did not respond." };
  const version = result.stdout.trim().slice(0, 100);
  if (harness === "codex") return { version };
  const minimum = minimumVersions[harness];
  if (!meetsMinimumVersion(result.stdout, minimum))
    return {
      version,
      error: `${HARNESS_LABELS[harness]} ${minimum.join(".")} or newer is required for evaluation.`,
    };
  return { version };
}

export async function discoverHarness(
  supervisor: ProcessSupervisor,
  harness: LocalHarness,
  cwd: string,
  signal?: AbortSignal,
): Promise<HarnessInfo> {
  const info: HarnessInfo = { id: harness, available: false, models: [] };
  try {
    const version = await probeHarnessVersion(supervisor, harness, cwd, signal);
    info.version = version.version;
    if (version.error) return { ...info, error: version.error };
    info.available = true;
    signal?.throwIfAborted();
    if (harness === "claude") {
      const auth = await supervisor.run({
        executable: harness,
        args: ["auth", "status"],
        cwd,
        processLimit: 3,
        timeoutMs: 15_000,
        signal,
      });
      signal?.throwIfAborted();
      try {
        const status: unknown = completed(auth) && JSON.parse(auth.stdout);
        if (record(status) && typeof status.loggedIn === "boolean")
          info.authenticated = status.loggedIn;
      } catch {
        // Do not expose parser diagnostics containing account data.
      }
      if (info.authenticated === undefined)
        info.error = "Claude authentication discovery failed.";
      return info;
    }
    if (harness === "opencode") {
      const [models, auth] = await Promise.allSettled([
        supervisor.run({
          executable: harness,
          args: ["--standalone", "models"],
          cwd,
          processLimit: 5,
          timeoutMs: 45_000,
          signal,
        }),
        supervisor.run({
          executable: harness,
          args: ["--standalone", "auth", "list", "--format", "json"],
          cwd,
          processLimit: 3,
          timeoutMs: 20_000,
          signal,
        }),
      ]);
      signal?.throwIfAborted();
      const failures: string[] = [];
      if (models.status === "fulfilled" && completed(models.value)) {
        const ids = models.value.stdout
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(isOpenCodeModel);
        info.models = [...new Set(ids)].map((id) => ({
          id,
          name: id,
          provider: id.split("/")[0],
        }));
      } else failures.push("OpenCode model discovery failed.");
      if (auth.status === "fulfilled" && completed(auth.value)) {
        try {
          const integrations: unknown = JSON.parse(auth.value.stdout);
          if (Array.isArray(integrations))
            info.authenticated = integrations.some(
              (integration) =>
                record(integration) &&
                Array.isArray(integration.connections) &&
                integration.connections.length > 0,
            );
        } catch {
          // Diagnostics can contain account information. Report only the failed check.
        }
      }
      if (info.authenticated === undefined)
        failures.push("OpenCode authentication discovery failed.");
      if (failures.length) info.error = failures.join(" ");
      return info;
    }
    const stop = new AbortController();
    let accountReceived = false,
      modelsReceived = false,
      rpcError = false;
    const seenCursors = new Set<string>();
    let modelRequest = 3;
    await supervisor.run({
      executable: harness,
      args: ["app-server", "--listen", "stdio://"],
      cwd,
      processLimit: 4,
      timeoutMs: 30_000,
      signal: signal ? AbortSignal.any([stop.signal, signal]) : stop.signal,
      keepStdinOpen: true,
      input: `${JSON.stringify({ id: 1, method: "initialize", params: { clientInfo: { name: "agent_evaluation_harness", title: "Agent Evaluation Harness", version: "0.1.0" }, capabilities: null } })}\n`,
      onLine(line, write) {
        let raw: unknown;
        try {
          raw = JSON.parse(line);
        } catch {
          return;
        }
        if (!record(raw)) return;
        if (raw.error) {
          rpcError = true;
          stop.abort();
          return;
        }
        if (raw.id === 1) {
          write(`${JSON.stringify({ method: "initialized" })}\n`);
          write(
            `${JSON.stringify({ id: 2, method: "account/read", params: { refreshToken: false } })}\n`,
          );
          write(
            `${JSON.stringify({ id: modelRequest, method: "model/list", params: { limit: 100, includeHidden: false } })}\n`,
          );
        }
        if (raw.id === 2 && record(raw.result)) {
          info.authenticated = Boolean(raw.result.account);
          accountReceived = true;
        }
        if (raw.id === modelRequest && record(raw.result)) {
          const data = Array.isArray(raw.result.data) ? raw.result.data : [];
          for (const item of data)
            if (record(item) && typeof item.model === "string")
              info.models.push({
                id: item.model,
                name:
                  typeof item.displayName === "string"
                    ? item.displayName
                    : item.model,
                provider: "openai",
              });
          const cursor = raw.result.nextCursor;
          if (typeof cursor === "string" && cursor) {
            if (seenCursors.has(cursor) || seenCursors.size > 20) {
              rpcError = true;
              stop.abort();
              return;
            }
            seenCursors.add(cursor);
            write(
              `${JSON.stringify({ id: ++modelRequest, method: "model/list", params: { limit: 100, includeHidden: false, cursor } })}\n`,
            );
          } else modelsReceived = true;
        }
        if (accountReceived && modelsReceived) stop.abort();
      },
    });
    signal?.throwIfAborted();
    if (rpcError || !accountReceived || !modelsReceived)
      throw new Error("Codex account or model discovery did not complete.");
    return info;
  } catch (error) {
    signal?.throwIfAborted();
    info.error =
      error instanceof Error ? error.message : "Harness discovery failed.";
    return info;
  }
}
