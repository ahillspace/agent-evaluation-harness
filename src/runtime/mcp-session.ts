import type { Json } from "../contracts.js";
import {
  InitializeResultSchema,
  LATEST_PROTOCOL_VERSION,
  SUPPORTED_PROTOCOL_VERSIONS,
} from "@modelcontextprotocol/sdk/types.js";
import type { ProcessSupervisor, ProcessSpec } from "./process-supervisor.js";

export class McpRequestError extends Error {
  constructor(
    readonly rpcError: { code: number; message: string; data?: Json },
  ) {
    super(rpcError.message);
    this.name = "McpRequestError";
  }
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
  private closed = false;
  constructor(supervisor: ProcessSupervisor, command: ProcessSpec) {
    this.ready = new Promise((resolve, reject) =>
      this.pending.set(1, { resolve, reject }),
    );
    this.running = supervisor
      .run({
        ...command,
        signal: command.signal
          ? AbortSignal.any([command.signal, this.stop.signal])
          : this.stop.signal,
        keepStdinOpen: true,
        input: `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: LATEST_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "aeh", version: "1" } } })}\n`,
        onLine: (line, write) => {
          let value: {
            id?: unknown;
            method?: unknown;
            result?: unknown;
            error?: unknown;
          } | null;
          try {
            value = JSON.parse(line);
          } catch {
            return;
          }
          if (!value || typeof value !== "object" || Array.isArray(value))
            return;
          if (Object.hasOwn(value, "method")) {
            if (typeof value.id === "number" || typeof value.id === "string")
              write(
                `${JSON.stringify({
                  jsonrpc: "2.0",
                  id: value.id,
                  ...(value.method === "ping"
                    ? { result: {} }
                    : {
                        error: { code: -32601, message: "Method not found." },
                      }),
                })}\n`,
              );
            return;
          }
          if (
            typeof value.id !== "number" ||
            (!Object.hasOwn(value, "result") && !Object.hasOwn(value, "error"))
          )
            return;
          const request = this.pending.get(value.id);
          if (!request) return;
          this.pending.delete(value.id);
          this.writer = write;
          if (Object.hasOwn(value, "error")) {
            const error = value.error as {
              code?: unknown;
              message?: unknown;
              data?: Json;
            } | null;
            request.reject(
              error &&
                typeof error.code === "number" &&
                Number.isInteger(error.code) &&
                typeof error.message === "string"
                ? new McpRequestError({
                    code: error.code,
                    message: error.message,
                    ...(Object.hasOwn(error, "data")
                      ? { data: error.data }
                      : {}),
                  })
                : new Error("MCP returned an invalid error response."),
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
      .finally(() => {
        this.closed = true;
        for (const request of this.pending.values())
          request.reject(
            new Error("MCP connection closed before its response."),
          );
        this.pending.clear();
      });
    // Observe early process failures while callers await the handshake.
    void this.running.catch(() => undefined);
  }
  async request(
    method: string,
    params: Record<string, Json> = {},
  ): Promise<unknown> {
    await this.ready;
    if (this.closed || !this.writer)
      throw new Error("MCP connection is closed.");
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
