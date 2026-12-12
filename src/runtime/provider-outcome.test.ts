import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { fixtureAgent } from "../../tests/fixtures/application.js";
import { createRuntime } from "./index.js";
import type { ProcessSpec } from "./process-supervisor.js";

const run = vi.hoisted(() => vi.fn<(spec: ProcessSpec) => Promise<unknown>>());
vi.mock("./platform.js", () => ({
  createPlatformServices: () => ({
    secrets: {},
    supervisor: {
      recover: async () => ({ recovered: 0 }),
      run,
      close: async () => {},
    },
  }),
}));

async function execute(events: unknown[], exitCode = 1, timeoutMs = 2000) {
  const directory = await mkdtemp(join(tmpdir(), "aeh-outcome-"));
  const runtime = createRuntime({ stateDirectory: directory });
  try {
    run.mockImplementation(async (spec) => {
      if (spec.args.includes("--bundled"))
        return {
          exitCode: 0,
          stdout: JSON.stringify({ models: [{ slug: fixtureAgent.model }] }),
        };
      if (spec.args.includes("--version"))
        return { exitCode: 0, stdout: "codex-cli fixture" };
      for (const event of events)
        spec.onLine?.(JSON.stringify(event), () => {});
      if (!events.length) {
        if (!spec.signal?.aborted)
          await new Promise<void>((resolve) =>
            spec.signal!.addEventListener("abort", () => resolve(), {
              once: true,
            }),
          );
        return { interrupted: true };
      }
      await writeFile(
        join(spec.cwd, "answer.json"),
        JSON.stringify({ answer: 42 }),
      );
      return { exitCode, stderr: "" };
    });
    return await runtime.execute({
      target: { kind: "managed", agent: fixtureAgent },
      question: { id: "q", text: "Question", tags: [] },
      runId: "run",
      attemptId: "attempt",
      artifactDirectory: directory,
      repetition: 1,
      timeoutMs,
      maxOutputBytes: 100000,
      signal: new AbortController().signal,
      onEvent() {},
      async checkpoint() {},
    });
  } finally {
    run.mockReset();
    await runtime.close();
    await rm(directory, { recursive: true, force: true });
  }
}

it("keeps recovered Codex diagnostics without discarding a completed answer", async () => {
  const events = [
    { type: "error", message: "Reconnecting" },
    {
      type: "item.completed",
      item: {
        type: "mcp_tool_call",
        tool: "submit_answer",
        status: "completed",
      },
    },
    { type: "turn.completed", usage: { input_tokens: 12, output_tokens: 1 } },
  ];
  await expect(execute(events, 0)).resolves.toMatchObject({
    answer: 42,
    transcript: events,
  });
  await expect(execute(events, 1)).rejects.toMatchObject({
    code: "target_failure",
  });
  await expect(
    execute([{ type: "turn.failed", error: { message: "Failed" } }], 0),
  ).rejects.toMatchObject({ code: "target_failure" });
});

it("takes one terminal failure envelope, with permanent authentication errors winning conflicts", async () => {
  for (const code of [undefined, "model_capacity"]) {
    await expect(
      execute([
        {
          type: "error",
          code: "model_capacity",
          message: "Busy",
          retryAfterMs: 500,
        },
        {
          type: "turn.failed",
          error: { statusCode: 401, code, message: "Rejected" },
        },
      ]),
    ).rejects.toMatchObject({
      executionFailure: { category: "authentication", transient: false },
      evidence: { statusCode: 401, providerCode: code ?? null },
    });
  }
});

it("retains the provider's structured retry delay", async () => {
  await expect(
    execute([
      {
        type: "turn.failed",
        error: { statusCode: 429, retryAfterMs: 120000, message: "Wait" },
      },
    ]),
  ).rejects.toMatchObject({
    executionFailure: { category: "rate-limit", retryAfterMs: 120000 },
  });
});

it("reports a target deadline as a timeout even when process cleanup returns interruption", async () => {
  await expect(execute([], 1, 500)).rejects.toMatchObject({
    code: "timeout",
    executionFailure: { category: "timeout", transient: false },
  });
});

it("uses both levels of a single error for authentication and retry delays", async () => {
  for (const [statusCode, nested] of [
    [401, 429],
    [503, 403],
  ] as const) {
    await expect(
      execute([
        {
          type: "turn.failed",
          error: {
            code: "model_capacity",
            statusCode,
            data: { statusCode: nested },
          },
        },
      ]),
    ).rejects.toMatchObject({
      executionFailure: { category: "authentication", transient: false },
    });
  }
  for (const [outer, inner] of [
    [120000, 400],
    [500, 120000],
    [120000, "unknown"],
  ]) {
    await expect(
      execute([
        {
          type: "turn.failed",
          error: {
            code: "model_capacity",
            retryAfterMs: outer,
            data: { retryAfterMs: inner },
          },
        },
      ]),
    ).rejects.toMatchObject({
      executionFailure: { category: "provider-capacity", retryAfterMs: 120000 },
    });
  }
});

it("does not interpret an array as a trusted Codex capacity code", async () => {
  await expect(
    execute([
      {
        type: "turn.failed",
        error: { code: ["model_capacity"], message: "Failed" },
      },
    ]),
  ).rejects.toMatchObject({
    executionFailure: { transient: false },
    evidence: { admissionRejected: false },
  });
});
