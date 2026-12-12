import { hasDuplicateJsonMembers } from "../contracts/json-members.js";
import type { Json } from "../contracts.js";
import { isCleanupAdmissionError } from "../contracts/execution-failure.js";
import { preservesNumber } from "../contracts/json-numbers.js";
import {
  invalidMcpOutput,
  duplicateMcpOutput,
  oversizedMcpOutput,
} from "./mcp-output.js";
import {
  InitializeResultSchema,
  JSONRPCMessageSchema,
  ListToolsResultSchema,
  LATEST_PROTOCOL_VERSION,
  SUPPORTED_PROTOCOL_VERSIONS,
} from "@modelcontextprotocol/sdk/types.js";
import type {
  ProcessSupervisor,
  ProcessSpec,
  ProcessResult,
} from "./process-supervisor.js";

export class McpRequestError extends Error {
  constructor(
    readonly rpcError: { code: number; message: string; data?: Json },
  ) {
    super(rpcError.message);
    this.name = "McpRequestError";
  }
}

export class McpProcessError extends Error {
  constructor(
    readonly code: "timeout" | "output_limit" | "evidence_failure",
    message = code === "timeout"
      ? "MCP process timed out."
      : code === "output_limit"
        ? oversizedMcpOutput
        : invalidMcpOutput,
  ) {
    super(message);
  }
}

function terminationError(result: ProcessResult) {
  const diagnostic = result.exitCode === 1 ? result.stderr.trim() : "";
  if (result.outputLimited || diagnostic === oversizedMcpOutput)
    return new McpProcessError("output_limit");
  if (diagnostic === duplicateMcpOutput)
    return new McpProcessError("evidence_failure", duplicateMcpOutput);
  if (result.invalidOutput || diagnostic === invalidMcpOutput)
    return new McpProcessError("evidence_failure");
  if (result.timedOut) return new McpProcessError("timeout");
  return new Error("MCP connection closed before its response.");
}

/** A stdio client whose complete process tree belongs to the runtime supervisor. */
export class McpSession {
  private serial = 1;
  private writer?: (line: string) => void;
  private readonly stop = new AbortController();
  private readonly pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >();
  private readonly running: Promise<unknown>;
  readonly ready: Promise<unknown>;
  private closed?: Error;
  constructor(
    supervisor: Pick<ProcessSupervisor, "run">,
    command: ProcessSpec,
  ) {
    this.ready = new Promise((resolve, reject) =>
      this.pending.set(1, { resolve, reject }),
    );
    this.running = supervisor
      .run({
        ...command,
        env:
          command.maxOutputBytes === undefined
            ? command.env
            : {
                ...command.env,
                AEH_MCP_OUTPUT_LIMIT: String(command.maxOutputBytes),
              },
        signal: command.signal
          ? AbortSignal.any([command.signal, this.stop.signal])
          : this.stop.signal,
        keepStdinOpen: true,
        input: `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: LATEST_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "aeh", version: "1" } } })}\n`,
        onLine: (line, write) => {
          let raw: unknown;
          let lostPrecision = false;
          try {
            raw = JSON.parse(
              line,
              (_key, value: unknown, context?: { source?: string }) => {
                if (
                  typeof value === "number" &&
                  (!context?.source || !preservesNumber(context.source, value))
                )
                  lostPrecision = true;
                return value;
              },
            );
          } catch {
            return;
          }
          const parsed = JSONRPCMessageSchema.safeParse(raw);
          if (!parsed.success) return;
          const value = parsed.data;
          if ("method" in value) {
            if ("id" in value)
              write(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: value.id,
                  ...(value.method === "ping"
                    ? { result: {} }
                    : {
                        error: { code: -32601, message: "Method not found." },
                      }),
                }) + "\n",
              );
            return;
          }
          if (typeof value.id !== "number") return;
          const request = this.pending.get(value.id);
          if (!request) return;
          this.pending.delete(value.id);
          this.writer = write;
          if (hasDuplicateJsonMembers(line)) {
            request.reject(
              new McpProcessError("evidence_failure", duplicateMcpOutput),
            );
          } else if (lostPrecision) {
            request.reject(
              new McpProcessError(
                "evidence_failure",
                "MCP returned a number that cannot be represented without losing precision.",
              ),
            );
          } else if ("error" in value) {
            request.reject(
              new McpRequestError(value.error as McpRequestError["rpcError"]),
            );
          } else {
            if (value.id === 1) {
              const initialized = InitializeResultSchema.safeParse(
                value.result,
              );
              if (!initialized.success) {
                request.reject(
                  new Error("MCP returned an invalid initialize response."),
                );
                return;
              }
              if (
                !SUPPORTED_PROTOCOL_VERSIONS.includes(
                  initialized.data.protocolVersion,
                )
              ) {
                request.reject(
                  new Error("MCP returned an unsupported protocol version."),
                );
                return;
              }
              write(
                `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`,
              );
            }
            request.resolve(value.result);
          }
        },
      })
      .then(
        (result) => this.finish(terminationError(result)),
        (error: unknown) => {
          this.finish(
            error instanceof Error
              ? error
              : new Error("The MCP process failed."),
          );
          // Only unresolved resources make close unsafe. Admission and launch failures
          // already reached the caller through the handshake or pending request.
          if (
            error &&
            typeof error === "object" &&
            "code" in error &&
            error.code === "cleanup_failed" &&
            !isCleanupAdmissionError(error)
          )
            throw error;
        },
      );
    void this.running.catch(() => undefined);
  }
  private finish(error: Error) {
    this.closed = error;
    for (const request of this.pending.values()) request.reject(error);
    this.pending.clear();
  }
  async request(
    method: string,
    params: Record<string, Json> = {},
  ): Promise<unknown> {
    await this.ready;
    if (this.closed) throw this.closed;
    if (!this.writer) throw new Error("MCP connection is closed.");
    const id = ++this.serial;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.writer!(
        `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`,
      );
    });
  }
  async close(): Promise<void> {
    this.stop.abort();
    await this.running;
  }
}

/** Enforce one bounded catalog contract while retaining provider-specific fields. */
export async function listMcpTools(
  client: McpSession,
): Promise<Record<string, unknown>[]> {
  const tools: Record<string, unknown>[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await client.request(
      "tools/list",
      cursor === undefined ? {} : { cursor },
    );
    const checked = ListToolsResultSchema.safeParse(page);
    if (
      !checked.success ||
      checked.data.tools.some((tool) => !tool.name.trim())
    )
      throw new Error("MCP returned an invalid tool catalog.");
    // The SDK drops unknown annotations when parsing a Tool.
    for (const tool of (page as { tools: Record<string, unknown>[] }).tools)
      tools.push(tool);
    cursor = checked.data.nextCursor;
    if (cursor !== undefined) {
      if (seen.has(cursor) || seen.size >= 20)
        throw new Error("MCP tool catalog pagination did not complete.");
      seen.add(cursor);
    }
  } while (cursor !== undefined);
  return tools;
}
