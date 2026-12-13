import { fitsJsonDepth, sqliteJsonDepth } from "../contracts/json.js";
import { hasDuplicateJsonMembers } from "../contracts/json-members.js";
import { once } from "node:events";
import {
  invalidMcpOutput,
  duplicateMcpOutput,
  oversizedMcpOutput,
  mcpLines,
} from "./mcp-output.js";
import { JSONRPCResponseSchema } from "@modelcontextprotocol/sdk/types.js";
import { Readable } from "node:stream";
import { randomUUID } from "node:crypto";
import { wireNumber } from "./wire-number.js";
import {
  immutableAnswerReceipt,
  recordedAnswerReceipt,
} from "./mcp-receipts.js";
import { createToolAllowance } from "./tool-budget.js";
import { spawn } from "node:child_process";
import { access, link, readFile, rm, writeFile } from "node:fs/promises";
import {
  answerFormatSchema,
  jsonSchema,
  researchEvidenceSchema,
} from "../contracts.js";
import {
  answerFormatJsonSchema,
  validateSubmittedAnswer,
} from "../contracts/answer-format.js";

// This bridge runs inside the target's existing containment scope, never as a separate worker.
const mode = process.argv[2];
const takeToolAllowance =
  process.env.AEH_TOOL_BUDGET === undefined
    ? () => true
    : createToolAllowance(JSON.parse(process.env.AEH_TOOL_BUDGET));
const answerFormat =
  mode === "answer" && process.argv[4]
    ? answerFormatSchema.parse(
        JSON.parse(await readFile(process.argv[4], "utf8")),
      )
    : undefined;
// Allow the largest supported run payload plus its JSON-RPC envelope.
// A bounded margin lets us parse an over-budget frame and reply to its ID.
// Beyond that margin, terminate the transport without waiting for a newline.
const requestBytes = 16_000_000 + 64 * 1024;
let inputFailed = false;
async function* requestLines() {
  try {
    yield* mcpLines(process.stdin, () => 2 * requestBytes, "reject");
  } catch {
    if (input.destroyed) return;
    inputFailed = true;
    process.stderr.write(
      "The MCP input stream failed or exceeded its transport limit.\n",
    );
    process.exitCode = 1;
    // The client may be waiting for a reply with its input pipe still open.
    process.stdin.destroy();
  }
}
const input = Readable.from(requestLines());
function stopInput() {
  input.destroy();
  process.stdin.destroy();
}
// Charge the actual bytes the supervisor captures, including local replies
// and the filtered catalog. Native clients keep only the transport frame cap.
let remainingOutput = Number(process.env.AEH_MCP_OUTPUT_LIMIT ?? Infinity);
function writeLine(line: string) {
  if (remainingOutput !== Infinity)
    remainingOutput -= Buffer.byteLength(line) + 1;
  return process.stdout.write(line + "\n");
}
const reply = (id: unknown, result: unknown) =>
  writeLine(JSON.stringify({ jsonrpc: "2.0", id, result }));
const failure = (id: unknown, message: string) =>
  writeLine(
    JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32602, message } }),
  );
const toolError = (id: unknown, text: string) =>
  reply(id, { isError: true, content: [{ type: "text", text }] });
const recordedReceipt = (id: unknown) => toolError(id, immutableAnswerReceipt);
const limitReceipt = (id: unknown) =>
  toolError(
    id,
    "The configured tool call limit was reached. Stop calling tools.",
  );

// The attempt and its output each add one container.
const answerDepthLimit = sqliteJsonDepth - 2;

type ClientMessage = {
  id?: unknown;
  method?: string;
  params?: { name?: string; arguments?: Record<string, unknown> };
};
function needsExactId(id: unknown) {
  return typeof id === "number" && !Number.isSafeInteger(id);
}
function parseRequest(line: string): ClientMessage {
  if (mode !== "answer") return JSON.parse(line);
  try {
    return JSON.parse(line, wireNumber);
  } catch (error) {
    // Only recover an envelope that will be rejected before sealing an answer.
    if (!(error instanceof RangeError)) throw error;
    const request: ClientMessage = JSON.parse(line);
    if (needsExactId(request.id)) return { id: request.id };
    if (
      (typeof request.id !== "string" && !Number.isSafeInteger(request.id)) ||
      fitsJsonDepth(request.params?.arguments?.answer, answerDepthLimit)
    )
      throw error;
    return request;
  }
}

function readRequest(line: string): ClientMessage | undefined {
  let request: ClientMessage;
  try {
    request = parseRequest(line);
  } catch {
    failure(null, "Invalid UTF-8 or JSON request.");
    return;
  }
  if (!request || typeof request !== "object" || Array.isArray(request)) {
    failure(null, "Invalid MCP message.");
    return;
  }
  // Any request can receive a local error. Echo its original numeric token,
  // while ordinary connection traffic still forwards the untouched line.
  if (needsExactId(request.id)) {
    request.id = { toJSON: () => numericRequestId(line) };
    if (mode !== "connection" || request.method === "tools/list") {
      failure(request.id, "Use a string or safe integer MCP request ID.");
      return;
    }
  }
  if (Buffer.byteLength(line) > requestBytes) {
    if (request.id !== undefined)
      failure(request.id, "The MCP request exceeds the size limit.");
    return;
  }
  return request;
}

// Node 22 provides JSON source tokens and rawJSON beyond the ES2023 type library.
const { rawJSON } = JSON as JSON & { rawJSON(source: string): unknown };

// The line is already valid JSON with a numeric ID. Scan only when replying
// locally. A reviver would descend recursively into unrelated tool arguments.
function numericRequestId(line: string) {
  let depth = 0;
  let source: string | undefined;
  for (let i = 0; i < line.length; i++) {
    const char = line[i];
    if (char === "{" || char === "[") depth++;
    else if (char === "}" || char === "]") depth--;
    else if (char === '"') {
      const start = i;
      while (++i < line.length && line[i] !== '"') {
        if (line[i] === "\\") i++;
      }
      if (depth !== 1) continue;
      const number = /^\s*:\s*([0-9.eE+-]+)/u.exec(line.slice(i + 1));
      // Follow JSON.parse for escaped names and repeated members.
      if (number && JSON.parse(line.slice(start, i + 1)) === "id")
        source = number[1];
    }
  }
  if (!source) throw new Error("Missing numeric MCP request ID.");
  return rawJSON(source);
}

// Preserve exact numeric limits, defaults and IDs when editing the wire catalog.
function exactNumber(
  _key: string,
  value: unknown,
  context?: { source: string },
) {
  return typeof value === "number" ? rawJSON(context!.source) : value;
}
function filterCatalog(line: string, selected: Set<string>): string {
  const catalog = JSON.parse(line, exactNumber) as {
    result: { tools: unknown[] };
  };
  catalog.result.tools = catalog.result.tools.filter(
    (tool) =>
      tool !== null &&
      typeof tool === "object" &&
      "name" in tool &&
      typeof tool.name === "string" &&
      selected.has(tool.name),
  );
  return JSON.stringify(catalog);
}

if (mode === "connection") {
  const encoded = process.argv
    .slice(3)
    .map((key) => {
      const part = process.env[key];
      if (part === undefined) throw new Error("The MCP binding is missing.");
      return part;
    })
    .join("");
  const binding = JSON.parse(encoded) as {
    command: string;
    args: string[];
    env: Record<string, string>;
    tools?: string[];
  };
  const selected = binding.tools?.length ? new Set(binding.tools) : undefined;
  const pendingToolLists = new Set<unknown>();
  const inherited = [
    "PATH",
    "PATHEXT",
    "SystemRoot",
    "WINDIR",
    "COMSPEC",
    "HOME",
    "USERPROFILE",
    "APPDATA",
    "LOCALAPPDATA",
    "TEMP",
    "TMP",
  ];
  const env = {
    ...Object.fromEntries(
      inherited.flatMap((name) =>
        process.env[name] ? [[name, process.env[name]!]] : [],
      ),
    ),
    ...binding.env,
  };
  const child = spawn(binding.command, binding.args, {
    env,
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],
  });
  const filterResponse = (line: string): string => {
    if (selected && pendingToolLists.size) {
      let raw: unknown;
      try {
        raw = JSON.parse(line);
      } catch {
        // Native clients own non-JSON provider diagnostics.
      }
      const parsed = JSONRPCResponseSchema.safeParse(raw);
      if (
        parsed.success &&
        pendingToolLists.delete(parsed.data.id) &&
        "result" in parsed.data &&
        Array.isArray(parsed.data.result.tools)
      ) {
        // Filtering rewrites the page, so reject ambiguous fields before they are lost.
        if (hasDuplicateJsonMembers(line)) throw new Error(duplicateMcpOutput);
        try {
          return filterCatalog(line, selected);
        } catch {
          return JSON.stringify({
            jsonrpc: "2.0",
            id: parsed.data.id,
            error: {
              code: -32602,
              message: "The MCP tool catalog could not be filtered.",
            },
          });
        }
      }
    }
    return line;
  };
  child.stderr.on("data", () => {
    /* Provider diagnostics can contain credentials. */
  });
  child.stdin.on("error", () => undefined);
  child.once("error", () => {
    process.stderr.write("The connection process could not start.\n");
    process.exitCode = 1;
    stopInput();
  });
  child.once("close", (code) => {
    process.exitCode ||= code ?? 1;
    stopInput();
  });
  input.on("data", (line: string) => {
    const request = readRequest(line);
    if (!request) return;
    if (selected && request.method === "tools/list" && request.id !== undefined)
      pendingToolLists.add(request.id);
    if (request.method === "tools/call") {
      if (
        selected &&
        (typeof request.params?.name !== "string" ||
          !selected.has(request.params.name))
      ) {
        if (request.id !== undefined)
          failure(
            request.id,
            "The requested tool is not enabled for this invocation.",
          );
        return;
      }
      if (!takeToolAllowance()) {
        if (request.id !== undefined) limitReceipt(request.id);
        return;
      }
    }
    child.stdin.write(line + "\n");
  });
  const stopServer = () => {
    // A broken transport cannot drain pending work. Stop the owned server and
    // release pipes that may also be held by descendants in the outer scope.
    child.kill("SIGKILL");
    child.stdin.destroy();
    child.stdout.destroy();
    child.stderr.destroy();
  };
  input.once("close", () => {
    if (inputFailed) stopServer();
    else child.stdin.end();
  });
  const availableBytes = () => Math.min(2 * requestBytes, remainingOutput);
  try {
    for await (const line of mcpLines(child.stdout, availableBytes)) {
      if (!writeLine(filterResponse(line))) await once(process.stdout, "drain");
    }
  } catch (error) {
    if (!inputFailed) {
      const message =
        error instanceof Error &&
        [invalidMcpOutput, duplicateMcpOutput, oversizedMcpOutput].includes(
          error.message,
        )
          ? error.message
          : "The MCP output stream failed.";
      process.stderr.write(message + "\n");
      process.exitCode = 1;
      stopServer();
      stopInput();
    }
  }
} else {
  const tool =
    mode === "answer"
      ? {
          name: "submit_answer",
          description:
            "Submit the final typed answer exactly once. Preserve JSON value types.",
          inputSchema: {
            type: "object",
            properties: {
              answer: answerFormat ? answerFormatJsonSchema(answerFormat) : {},
            },
            required: ["answer"],
            additionalProperties: false,
          },
        }
      : {
          name: "read_evidence",
          description:
            "Read saved run evidence. Expected answers require includeGold: true and are audited. Use an attempt’s nextEventCursor as eventCursor to retrieve subsequent pages for that result.",
          inputSchema: {
            type: "object",
            properties: {
              runId: { type: "string", minLength: 1, maxLength: 200 },
              resultId: { type: "string", minLength: 1, maxLength: 200 },
              eventCursor: {
                type: "integer",
                minimum: 0,
                maximum: Number.MAX_SAFE_INTEGER,
              },
              includeGold: { type: "boolean", default: false },
            },
            required: ["runId"],
            additionalProperties: false,
          },
        };
  async function rejectSubmission(
    id: unknown,
    error: string,
    answer?: unknown,
  ) {
    await writeFile(
      process.argv[3]! + ".rejection.json",
      // The attempt wraps rejection inside failure.transport.
      JSON.stringify(
        fitsJsonDepth(answer, sqliteJsonDepth - 4)
          ? { error, answer }
          : { error, answerOmitted: "Too deeply nested to save." },
      ),
      "utf8",
    );
    toolError(
      id,
      error +
        " Correct the answer format and call submit_answer again. No answer was recorded.",
    );
  }
  for await (const line of input) {
    const request = readRequest(line);
    if (request?.id === undefined) continue;
    if (request.method === "initialize") {
      reply(request.id, {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: `aeh-${mode}`, version: "1.0.0" },
      });
      continue;
    }
    if (request.method === "ping") {
      reply(request.id, {});
      continue;
    }
    if (request.method === "tools/list") {
      reply(request.id, { tools: [tool] });
      continue;
    }
    if (request.method !== "tools/call" || request.params?.name !== tool.name) {
      failure(request.id, "Unknown method or tool.");
      continue;
    }
    try {
      const args = request.params.arguments ?? {};
      if (mode === "answer") {
        try {
          await access(process.argv[3]!);
          recordedReceipt(request.id);
          continue;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
      }
      if (!takeToolAllowance()) {
        limitReceipt(request.id);
        continue;
      }
      if (mode === "answer") {
        if (hasDuplicateJsonMembers(line)) {
          await rejectSubmission(
            request.id,
            "Remove duplicate JSON fields from the submission.",
          );
          continue;
        }
        if (!Object.hasOwn(args, "answer") || Object.keys(args).length !== 1) {
          await rejectSubmission(
            request.id,
            "Provide exactly one answer value.",
          );
          continue;
        }
        // Check the attempt.output limit before recursively copying the answer.
        if (!fitsJsonDepth(args.answer, answerDepthLimit)) {
          await rejectSubmission(
            request.id,
            "The answer is too deeply nested to save.",
          );
          continue;
        }
        const parsed = jsonSchema.safeParse(args.answer);
        if (!parsed.success) {
          await rejectSubmission(
            request.id,
            "Provide finite JSON numbers that retain their precision. Quote exact values as strings when supported.",
          );
          continue;
        }
        if (answerFormat) {
          const validation = validateSubmittedAnswer(answerFormat, parsed.data);
          if (!validation.ok) {
            await rejectSubmission(
              request.id,
              validation.error ??
                "The answer does not match the public format.",
              parsed.data,
            );
            continue;
          }
        }
        // Publish exclusively only after the write completes. A failed write
        // must never leave a partial file that looks like a sealed answer.
        const file = process.argv[3]!;
        const staging = file + "." + randomUUID();
        try {
          await writeFile(staging, JSON.stringify({ answer: parsed.data }), {
            flag: "wx",
            mode: 0o600,
          });
          await link(staging, file);
        } finally {
          await rm(staging, { force: true });
        }
        reply(request.id, {
          content: [{ type: "text", text: recordedAnswerReceipt }],
        });
      } else {
        const query = researchEvidenceSchema.safeParse(args);
        if (!query.success) {
          toolError(
            request.id,
            "Invalid evidence request. Check runId, resultId, eventCursor and includeGold. Omit resultId to request all results.",
          );
          continue;
        }
        const response = await fetch(process.env.AEH_EVIDENCE_URL!, {
          method: "POST",
          headers: {
            authorization: `Bearer ${process.env.AEH_EVIDENCE_TOKEN}`,
            "content-type": "application/json",
          },
          body: JSON.stringify(query.data),
          signal: AbortSignal.timeout(30_000),
        });
        if (!response.ok) throw new Error("Evidence request was rejected.");
        const evidence = await response.text();
        reply(request.id, { content: [{ type: "text", text: evidence }] });
      }
    } catch (error) {
      if (
        mode === "answer" &&
        (error as NodeJS.ErrnoException).code === "EEXIST"
      ) {
        recordedReceipt(request.id);
        continue;
      }
      toolError(request.id, "The request could not be completed.");
    }
  }
}
