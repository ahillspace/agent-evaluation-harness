import {
  duplicateJsonMembers,
  hasDuplicateJsonMembers,
} from "../contracts/json-members.js";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { writeFile, rename } from "node:fs/promises";
import { buffer } from "node:stream/consumers";
import path from "node:path";
import { z } from "zod";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import type { AgentConfig, Json, RuntimeEvent } from "../contracts.js";
import { jsonSchema } from "../contracts.js";
import { isCleanupAdmissionError } from "../contracts/execution-failure.js";
import { postOnce, readResponse } from "./http-transport.js";
import { wireNumber } from "./wire-number.js";
import { publicMcpResult } from "../contracts/mcp-result.js";
import {
  defaultBedrockMaxOutputTokens,
  validateModelSettings,
} from "../contracts/model-settings.js";
import {
  ANSWER_BRIDGE,
  createHarnessBridges,
  isAnswerReceipt,
  record,
} from "./harness.js";
import type { McpBinding } from "./connections.js";
import {
  listMcpTools,
  McpProcessError,
  McpRequestError,
  McpSession,
} from "./mcp-session.js";
import type { ProcessSupervisor } from "./process-supervisor.js";

const messageSchema = z.object({
  role: z.enum(["user", "assistant"]),
  content: z.array(z.record(jsonSchema)),
});
const conversationSchema = z.object({
  id: z.string(),
  fingerprint: z.string(),
  pending: z.boolean(),
  messages: z.array(messageSchema),
});
type Message = z.infer<typeof messageSchema>;
const reasoningContentSchema = z.union([
  z
    .object({
      reasoningText: z
        .object({
          text: z.string(),
          signature: z.string().optional(),
        })
        .strict(),
    })
    .strict(),
  z.object({ redactedContent: z.string() }).strict(),
]);

function validAssistantBlock(block: Message["content"][number]): boolean {
  const keys = Object.keys(block);
  if (keys.length !== 1) return false;
  switch (keys[0]) {
    case "text":
      return typeof block.text === "string";
    case "reasoningContent":
      return reasoningContentSchema.safeParse(block.reasoningContent).success;
    case "toolUse":
      // Tool IDs and inputs are checked together against the entire batch below.
      return true;
    default:
      return false;
  }
}

const responseSchema = z.object({
  output: z.object({ message: messageSchema }),
  stopReason: z.string(),
});
// A non-plain token stays invalid for ordinary JSON validation while retaining
// its exact wire digits for a repeat submission that can only receive a receipt.
class ExactWireNumber {
  constructor(readonly source: string) {}
  toJSON() {
    return (JSON as JSON & { rawJSON(source: string): unknown }).rawJSON(
      this.source,
    );
  }
}

const repeatedAnswer = z
  .object({
    toolUse: z
      .object({
        name: z.literal(`${ANSWER_BRIDGE}_submit_answer`),
        toolUseId: z.string(),
        input: z.custom<Record<string, Json>>(
          (value) => record(value) && !(value instanceof ExactWireNumber),
        ),
      })
      .catchall(jsonSchema),
  })
  .strict();
const sealedResponseSchema = responseSchema.extend({
  output: z.object({
    message: messageSchema.extend({
      content: z.array(z.record(jsonSchema).or(repeatedAnswer)),
    }),
  }),
});
const tokenCount = z.number().int().safe().nonnegative();
const usageSchema = z.object({
  inputTokens: tokenCount,
  outputTokens: tokenCount,
  totalTokens: tokenCount.optional(),
  cacheReadInputTokens: tokenCount.optional(),
  cacheWriteInputTokens: tokenCount.optional(),
});

type BedrockUsage = {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens?: number;
};

export class BedrockFailure extends Error {
  usage?: BedrockUsage;
  evidence?: { transcript: Json[]; text: string };
  toolActivity = false;
  constructor(
    message: string,
    readonly code: string,
    readonly status?: number,
    readonly retryAfterMs?: number,
  ) {
    super(message);
  }
}

function responseUsage(value: unknown) {
  const {
    inputTokens,
    outputTokens,
    totalTokens,
    cacheReadInputTokens: read,
    cacheWriteInputTokens: written,
  } = usageSchema.parse(value);
  // Some gateways include cache classes in input. Only the reported total
  // disambiguates that convention from separate counters.
  const cache = (read ?? 0) + (written ?? 0);
  const inclusive =
    totalTokens === undefined ? inputTokens : totalTokens - outputTokens;
  if (
    !Number.isSafeInteger(inclusive + outputTokens) ||
    cache > inclusive ||
    (inclusive !== inputTokens && inclusive !== inputTokens + cache) ||
    (cache > 0 && totalTokens === undefined)
  )
    throw new BedrockFailure(
      "Bedrock returned inconsistent token counts.",
      "evidence_failure",
    );
  return {
    inputTokens: inclusive,
    outputTokens,
    ...(read === undefined ? {} : { cacheReadTokens: read }),
    ...(written === undefined ? {} : { cacheWriteTokens: written }),
  };
}

function retryAfterMs(header: string | undefined): number | undefined {
  if (!header) return undefined;
  if (/^\d+$/.test(header))
    return Math.min(Number(header) * 1000, Number.MAX_SAFE_INTEGER);
  const date = new Date(header);
  if (Number.isFinite(date.getTime()) && date.toUTCString() === header)
    return Math.max(0, date.getTime() - Date.now());
}

function decodeResponse(bytes: Uint8Array, sealed: boolean) {
  let json: string;
  let decoded: unknown;
  try {
    json = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    // Validate what the provider sent. Filtering the wire JSON can change tool inputs.
    decoded = JSON.parse(
      json,
      (key, value: unknown, context?: { source?: string }) => {
        const checked = wireNumber(key, value, context);
        return sealed && Number.isNaN(checked) && context?.source
          ? new ExactWireNumber(context.source)
          : checked;
      },
    );
  } catch {
    throw new BedrockFailure(
      "Bedrock returned invalid UTF-8 or JSON.",
      "evidence_failure",
    );
  }
  let duplicate = false;
  for (const [field] of duplicateJsonMembers(json)) {
    if (field === "usage")
      throw new BedrockFailure(
        "Bedrock returned duplicate usage fields.",
        "evidence_failure",
      );
    duplicate = true;
  }
  return { decoded, duplicate };
}

const historyFile = "bedrock-conversation.json";
const defaultOutputLimit = 4_000_000;
const checkpointOverhead =
  Buffer.byteLength(
    JSON.stringify({ id: "", fingerprint: "", pending: false, messages: [] }),
  ) +
  36 +
  64 -
  2; // UUID and SHA-256 hex, excluding the message array.

export async function readBedrockHistory(
  directory: string,
  maximum = defaultOutputLimit,
) {
  const filename = path.join(directory, historyFile);
  try {
    // The checkpoint has a fixed UUID, fingerprint and pending flag outside messages.
    // The inclusive stream end allows one byte past the limit to detect overflow.
    const limit = maximum + checkpointOverhead;
    const bytes = await buffer(createReadStream(filename, { end: limit }));
    if (bytes.length > limit)
      throw new BedrockFailure(
        "Bedrock conversation history exceeds the output limit.",
        "output_limit",
      );
    const text = new TextDecoder("utf-8", {
      fatal: true,
      ignoreBOM: true,
    }).decode(bytes);
    const history: unknown = JSON.parse(text);
    if (hasDuplicateJsonMembers(text))
      throw new BedrockFailure(
        "The saved Bedrock conversation contains duplicate JSON fields.",
        "continuity_failed",
      );
    const state = conversationSchema.parse(history);
    if (state.pending)
      throw new BedrockFailure(
        "The Bedrock conversation has an unresolved invocation.",
        "continuity_failed",
      );

    // Earlier writers saved one unsent prompt before marking the request pending.
    // Only discard that exact shape, in memory, before choosing the next input.
    const last = state.messages.at(-1);
    if (last?.role === "user" && last.content.length === 1) {
      const block = last.content[0]!;
      if (typeof block.text === "string" && Object.keys(block).length === 1)
        state.messages.pop();
    }
    const end = state.messages.at(-1);
    if (
      end &&
      (end.role !== "assistant" ||
        !end.content.length ||
        end.content.some(
          (block) =>
            !validAssistantBlock(block) || Object.hasOwn(block, "toolUse"),
        ))
    )
      throw new BedrockFailure(
        "The saved Bedrock conversation does not end at a completed turn.",
        "continuity_failed",
      );
    return state;
  } catch (error) {
    if (error instanceof BedrockFailure) throw error;
    throw new BedrockFailure(
      "The saved Bedrock conversation is unavailable.",
      "continuity_failed",
    );
  }
}

export async function invokeBedrock(input: {
  agent: AgentConfig;
  directory: string;
  prompt: string;
  role: "target" | "researcher" | "judge";
  mcp: McpBinding[];
  env: Record<string, string>;
  supervisor: ProcessSupervisor;
  signal: AbortSignal;
  admissionSignal?: AbortSignal;
  beforeAdmission?(): void;
  timeoutMs: number;
  maxOutputBytes?: number;
  answerFormatPath?: string;
  conversationId?: string;
  onEvent?: (event: RuntimeEvent) => void;
  sanitize: (value: string) => string;
}) {
  input = {
    ...input,
    signal: AbortSignal.any([
      input.signal,
      AbortSignal.timeout(input.timeoutMs),
    ]),
  };
  const settings = validateModelSettings("bedrock", input.agent.settings);
  const connection = input.agent.connections.find(
    (binding) => binding.provider === "amazon-bedrock",
  );
  if (!connection || !input.env.AWS_BEARER_TOKEN_BEDROCK)
    throw new BedrockFailure(
      "Select saved Bedrock bearer credentials.",
      "configuration_error",
    );
  const endpoint = String(
    connection.settings.baseUrl ??
      `https://bedrock-runtime.${connection.settings.region}.amazonaws.com`,
  ).replace(/\/+$/, "");
  const url = `${endpoint}/model/${encodeURIComponent(input.agent.model)}/converse`;
  const fingerprint = createHash("sha256")
    .update(JSON.stringify({ agent: input.agent, role: input.role }))
    .digest("hex");
  const filename = path.join(input.directory, historyFile);
  const maximum = input.maxOutputBytes ?? defaultOutputLimit;
  let state: z.infer<typeof conversationSchema> = {
    id: randomUUID(),
    fingerprint,
    pending: false,
    messages: [],
  };
  if (input.conversationId) {
    state = await readBedrockHistory(input.directory, maximum);
    if (state.id !== input.conversationId || state.fingerprint !== fingerprint)
      throw new BedrockFailure(
        "The Bedrock conversation cannot resume with a different ID or settings.",
        "continuity_failed",
      );
  }
  const save = async () => {
    if (input.role !== "researcher") return;
    const temporary = filename + ".tmp";
    await writeFile(temporary, input.sanitize(JSON.stringify(state)), {
      encoding: "utf8",
      mode: 0o600,
    });
    await rename(temporary, filename);
  };
  const transcript: Json[] = [];
  // Provider history also retains blocks, such as reasoning, that do not become events.
  let historyBytes = Buffer.byteLength(JSON.stringify(state.messages));
  const appendHistory = (message: Message) => {
    historyBytes +=
      Buffer.byteLength(JSON.stringify(message)) +
      (state.messages.length ? 1 : 0);
    if (historyBytes > maximum)
      throw new BedrockFailure(
        "Bedrock conversation history exceeds the output limit.",
        "output_limit",
      );
    state.messages.push(message);
  };
  let toolCalls = 0;
  let bytes = 0,
    inputTokens = 0,
    outputTokens = 0,
    awaitingUsage = false,
    lastText = "",
    toolActivity = false;
  let cachedInputTokens: number | undefined;
  let completeCache = true;
  const totals = (): BedrockUsage => ({
    inputTokens,
    outputTokens,
    ...(completeCache && cachedInputTokens !== undefined
      ? { cachedInputTokens }
      : {}),
  });
  const withEvidence = (failure: BedrockFailure) => {
    if (!awaitingUsage) failure.usage = totals();
    failure.toolActivity = toolActivity;
    failure.message = input.sanitize(failure.message);
    failure.evidence = { transcript, text: lastText };
    return failure;
  };
  const emit = (event: RuntimeEvent) => {
    const encoded = input.sanitize(JSON.stringify(event));
    bytes += Buffer.byteLength(encoded);
    if (bytes > maximum)
      throw new BedrockFailure(
        "The invocation exceeded its output limit.",
        "output_limit",
      );
    const safe = JSON.parse(encoded) as RuntimeEvent;
    transcript.push(safe as unknown as Json);
    if (safe.type === "message") lastText = safe.message;
    input.onEvent?.(safe);
  };
  const env = { ...input.env };
  const bridges = createHarnessBridges(
    {
      mcp: input.mcp,
      role: input.role,
      cwd: input.directory,
      answerFormatPath: input.answerFormatPath,
    },
    env,
  );
  const clients: McpSession[] = [];
  const serverInstructions: string[] = [];
  const tools = new Map<
    string,
    {
      client: McpSession;
      server: string;
      name: string;
      method: string;
      spec: Json;
    }
  >();
  const registerTool = (
    client: McpSession,
    server: string,
    tool: { name: string; description: string; inputSchema: Json },
    method = "tools/call",
  ) => {
    const name = `${server}_${tool.name}`.replace(/[^a-zA-Z0-9_-]/g, "_");
    const key =
      name.length <= 64
        ? name
        : name.slice(0, 48) +
          createHash("sha256").update(name).digest("hex").slice(0, 16);
    if (tools.has(key))
      throw new BedrockFailure(
        "MCP tool names conflict.",
        "configuration_error",
      );
    tools.set(key, {
      client,
      server,
      name: tool.name,
      method,
      spec: {
        toolSpec: {
          name: key,
          description: tool.description,
          inputSchema: { json: tool.inputSchema },
        },
      },
    });
  };
  const admission = input.admissionSignal
    ? AbortSignal.any([input.signal, input.admissionSignal])
    : input.signal;
  const reservation = bridges.length
    ? await input.supervisor.reserve(bridges.length, admission)
    : undefined;
  // Bridge processes must survive Pause once the first request is admitted.
  const withdrawal = new AbortController();
  const withdraw = () => withdrawal.abort(input.admissionSignal?.reason);
  const bridgeSignal = AbortSignal.any([input.signal, withdrawal.signal]);
  const setupBridges = async () => {
    try {
      for (const bridge of bridges) {
        admission.throwIfAborted();
        const client = new McpSession(reservation!, {
          executable: bridge.command,
          args: bridge.args,
          env,
          cwd: input.directory,
          timeoutMs: input.timeoutMs,
          signal: bridgeSignal,
          processLimit: 5,
          maxOutputBytes: maximum,
        });
        clients.push(client);
        const initialized = await client.ready;
        if (record(initialized) && typeof initialized.instructions === "string")
          serverInstructions.push(
            `MCP server ${bridge.name} instructions:\n${initialized.instructions}`,
          );
        if (
          record(initialized) &&
          record(initialized.capabilities) &&
          initialized.capabilities.resources
        ) {
          for (const resource of resourceTools)
            registerTool(client, bridge.name, resource, resource.method);
        }
        if (
          record(initialized) &&
          record(initialized.capabilities) &&
          !initialized.capabilities.tools
        )
          continue;
        for (const tool of await listMcpTools(client)) {
          if (
            typeof tool.name !== "string" ||
            (bridge.tools.length > 0 && !bridge.tools.includes(tool.name))
          )
            continue;
          const metadata = {
            annotations: tool.annotations,
            outputSchema: tool.outputSchema,
          };
          const description = String(tool.description ?? tool.name);
          registerTool(client, bridge.name, {
            name: tool.name,
            description:
              tool.annotations || tool.outputSchema
                ? `${description}\nMCP metadata: ${JSON.stringify(metadata)}`
                : description,
            inputSchema: jsonSchema.parse(tool.inputSchema),
          });
        }
      }
      admission.throwIfAborted();
    } catch (error) {
      // A stopped process rejects its pending handshake with a transport error.
      if (!isCleanupAdmissionError(error)) withdrawal.signal.throwIfAborted();
      throw error;
    }
  };
  const execute = async () => {
    input.admissionSignal?.addEventListener("abort", withdraw);
    try {
      await setupBridges();
      // The acknowledged checkpoint must contain only settled history.
      if (!input.conversationId) await save();
      emit({
        type: "conversation.created",
        message: "Bedrock conversation established.",
        data: { conversationId: state.id },
      });
      const prompt: Message = {
        role: "user",
        content: [{ text: input.prompt }],
      };
      if (input.role === "researcher") appendHistory(prompt);
      else state.messages.push(prompt);
      let admitted = false;
      while (true) {
        input.signal.throwIfAborted();
        state.pending = true;
        await save();
        const request = JSON.stringify({
          system: [
            { text: input.agent.systemPrompt },
            ...serverInstructions.map((text) => ({ text })),
          ],
          messages: state.messages,
          inferenceConfig: {
            maxTokens:
              settings.maxOutputTokens ?? defaultBedrockMaxOutputTokens,
            ...(settings.temperature === undefined
              ? {}
              : { temperature: settings.temperature }),
          },
          ...(tools.size
            ? {
                toolConfig: {
                  tools: [...tools.values()].map((tool) => tool.spec),
                },
              }
            : {}),
        });
        const requestBody = input.sanitize(request);
        // The judge prompt already contains JSON, escaped again in the wire body.
        if (
          input.role === "judge" &&
          (requestBody !== request ||
            input.sanitize(input.prompt) !== input.prompt)
        )
          throw new BedrockFailure(
            "The judge input contains a configured credential. No request was sent.",
            "evidence_failure",
          );
        if (!admitted) {
          try {
            admission.throwIfAborted();
            input.beforeAdmission?.();
          } catch (error) {
            // Undo only the unsubmitted prompt, retaining the acknowledged conversation.
            if (input.role === "researcher") {
              state.messages.pop();
              state.pending = false;
              await save();
            }
            throw error;
          }
          input.admissionSignal?.removeEventListener("abort", withdraw);
          admitted = true;
        }
        awaitingUsage = true;
        const response = await postOnce(
          url,
          { Authorization: `Bearer ${input.env.AWS_BEARER_TOKEN_BEDROCK}` },
          requestBody,
          input.signal,
        );
        const status = response.statusCode;
        if (status !== 200) {
          if (status && [400, 401, 403, 404, 429].includes(status))
            awaitingUsage = false;
          response.destroy();
          throw new BedrockFailure(
            `Bedrock returned HTTP ${status} instead of a completed Converse response.`,
            "infrastructure_failure",
            status,
            retryAfterMs(response.headers["retry-after"]),
          );
        }
        const bytes = await readResponse(
          response,
          maximum,
          input.signal,
          (code, message) =>
            new BedrockFailure(
              message,
              code === "response_too_large"
                ? "output_limit"
                : "evidence_failure",
            ),
        );
        const answerRecorded =
          input.role === "target" &&
          toolCalls > 0 &&
          existsSync(path.join(input.directory, "answer.json"));
        const { decoded, duplicate } = decodeResponse(bytes, answerRecorded);
        // A rejected assistant message can still have a complete usage report.
        const usage = responseUsage(
          record(decoded) ? decoded.usage : undefined,
        );
        inputTokens += usage.inputTokens;
        outputTokens += usage.outputTokens;
        if (!Number.isSafeInteger(inputTokens + outputTokens))
          throw new BedrockFailure(
            "Bedrock usage exceeds the supported range.",
            "evidence_failure",
          );
        if (usage.cacheReadTokens === undefined) completeCache = false;
        else
          cachedInputTokens = (cachedInputTokens ?? 0) + usage.cacheReadTokens;
        awaitingUsage = false;
        emit({
          type: "usage",
          message: "Bedrock response completed.",
          data: usage,
        });
        if (duplicate)
          throw new BedrockFailure(
            "Bedrock returned duplicate JSON fields.",
            "evidence_failure",
          );
        const body: z.infer<typeof responseSchema> = (
          answerRecorded ? sealedResponseSchema : responseSchema
        ).parse(decoded);
        if (body.output.message.role !== "assistant")
          throw new BedrockFailure(
            "Bedrock returned an invalid assistant message.",
            "evidence_failure",
          );
        if (
          !body.output.message.content.length ||
          !body.output.message.content.every(validAssistantBlock)
        )
          throw new BedrockFailure(
            "Bedrock returned an invalid assistant content block.",
            "evidence_failure",
          );
        appendHistory(body.output.message);
        const rawText = body.output.message.content
          .filter((block) => typeof block.text === "string")
          .map((block) => block.text)
          .join("\n");
        const text = input.sanitize(rawText);
        if (text) emit({ type: "message", message: text });
        const calls = body.output.message.content.filter((block) =>
          Object.hasOwn(block, "toolUse"),
        );
        if (calls.length && body.stopReason !== "tool_use")
          throw new BedrockFailure(
            "Bedrock stopped without authorizing tool use.",
            "target_failure",
          );
        if (!calls.length) {
          if (
            body.stopReason !== "end_turn" &&
            body.stopReason !== "stop_sequence"
          )
            throw new BedrockFailure(
              `Bedrock stopped before completing the answer (${body.stopReason}).`,
              "target_failure",
            );
          state.pending = false;
          await save();
          return {
            text,
            textRedacted: text !== rawText,
            conversationId: state.id,
            transcript,
            usage: totals(),
          };
        }
        const ids = new Set<string>();
        const batch = calls.map(({ toolUse: call }) => {
          const tool =
            record(call) && typeof call.name === "string"
              ? tools.get(call.name)
              : undefined;
          if (
            !tool ||
            !record(call) ||
            typeof call.toolUseId !== "string" ||
            !call.toolUseId ||
            ids.has(call.toolUseId) ||
            !record(call.input)
          )
            throw new BedrockFailure(
              "Bedrock requested an unconfigured or invalid tool.",
              "target_failure",
            );
          const args = JSON.stringify(call.input);
          if (input.sanitize(args) !== args)
            throw new BedrockFailure(
              "The requested tool arguments contain a configured credential.",
              "evidence_failure",
            );
          ids.add(call.toolUseId);
          return {
            tool,
            toolUseId: call.toolUseId,
            args: call.input as Record<string, Json>,
            // The event store only supports ordinary JSON numbers. Keep the
            // original JSON text for an unrepresentable repeat instead.
            argumentsJson:
              answerRecorded &&
              tool.server === ANSWER_BRIDGE &&
              !jsonSchema.safeParse(call.input).success
                ? args
                : undefined,
          };
        });
        // Admit the whole batch before dispatch. Until an answer is sealed,
        // every submission might be rejected and spend a call.
        const requested = batch.filter(
          ({ tool }) =>
            !answerRecorded ||
            tool.server !== ANSWER_BRIDGE ||
            tool.name !== "submit_answer",
        ).length;
        if (toolCalls + requested > settings.maxTurns)
          throw new BedrockFailure(
            "The configured tool call limit was reached.",
            "target_failure",
          );
        const results: Message["content"] = [];
        for (const { tool, toolUseId, args, argumentsJson } of batch) {
          input.signal.throwIfAborted();
          toolActivity = true;
          emit({
            type: "tool.started",
            message: tool.name,
            data: {
              server: tool.server,
              tool: tool.name,
              method: tool.method,
              ...(argumentsJson === undefined
                ? { arguments: args }
                : { argumentsJson }),
            },
          });
          let result: Json;
          try {
            result = jsonSchema.parse(
              await tool.client.request(
                tool.method,
                tool.method === "tools/call"
                  ? {
                      name: tool.name,
                      arguments: args,
                    }
                  : args,
              ),
            );
          } catch (error) {
            if (!(error instanceof McpRequestError)) throw error;
            result = {
              isError: true,
              content: [{ type: "text", text: JSON.stringify(error.rpcError) }],
            };
          }
          // A preceding submission in this same batch may have sealed the answer.
          if (
            !isAnswerReceipt({ server: tool.server, tool: tool.name, result })
          )
            toolCalls++;
          emit({ type: "tool.completed", message: tool.name, data: result });
          const projected = publicMcpResult(result);
          results.push({
            toolResult: {
              toolUseId,
              content:
                tool.method === "tools/call" ||
                (record(result) && result.isError)
                  ? toolResultContent(projected)
                  : resourceResultContent(tool.method, projected),
              status: record(result) && result.isError ? "error" : "success",
            },
          });
        }
        appendHistory({ role: "user", content: results });
      }
    } catch (error) {
      input.admissionSignal?.removeEventListener("abort", withdraw);
      if (
        isCleanupAdmissionError(error) ||
        (input.admissionSignal?.aborted &&
          error === input.admissionSignal.reason)
      )
        throw error;
      const failure =
        error instanceof BedrockFailure
          ? error
          : error instanceof McpProcessError
            ? new BedrockFailure(error.message, error.code)
            : new BedrockFailure(
                error instanceof z.ZodError
                  ? "The provider or tool response failed validation."
                  : "The Bedrock transport or tool invocation did not complete.",
                error instanceof z.ZodError
                  ? "evidence_failure"
                  : "infrastructure_failure",
              );
      throw withEvidence(failure);
    }
  };
  // Settle execution before closing the bridges, even on admission failure.
  const [execution] = await Promise.allSettled([execute()]);
  const closures = await Promise.allSettled(
    clients.map((client) => client.close()),
  );
  reservation?.release();
  const cleanupFailed = closures.some((result) => result.status === "rejected");
  if (
    cleanupFailed &&
    (execution.status === "rejected" || input.signal.aborted)
  )
    throw withEvidence(
      new BedrockFailure(
        "MCP cleanup could not be confirmed.",
        "cleanup_failed",
      ),
    );
  if (execution.status === "rejected") throw execution.reason;
  // Preserve provider evidence if cancellation won while the bridges were draining.
  if (input.signal.aborted)
    throw withEvidence(
      new BedrockFailure("The invocation was interrupted.", "interrupted"),
    );
  return {
    ...execution.value,
    cleanup: cleanupFailed ? ("unavailable" as const) : ("complete" as const),
  };
}

const resourceTools: Array<{
  name: string;
  method: string;
  description: string;
  inputSchema: Json;
}> = [
  {
    name: "mcp_list_resources",
    method: "resources/list",
    description:
      "List resources available from this connected MCP server. Follow nextCursor to retrieve later pages.",
    inputSchema: {
      type: "object",
      properties: { cursor: { type: "string" } },
      additionalProperties: false,
    },
  },
  {
    name: "mcp_list_resource_templates",
    method: "resources/templates/list",
    description:
      "List resource templates available from this connected MCP server. Follow nextCursor to retrieve later pages.",
    inputSchema: {
      type: "object",
      properties: { cursor: { type: "string" } },
      additionalProperties: false,
    },
  },
  {
    name: "mcp_read_resource",
    method: "resources/read",
    description: "Read a resource URI from this connected MCP server.",
    inputSchema: {
      type: "object",
      properties: { uri: { type: "string" } },
      required: ["uri"],
      additionalProperties: false,
    },
  },
];

function resourceResultContent(
  method: string,
  result: Json,
): Array<Record<string, Json>> {
  if (!record(result))
    throw new BedrockFailure(
      "MCP returned an invalid resource response.",
      "evidence_failure",
    );
  if (method === "resources/read") {
    if (!Array.isArray(result.contents))
      throw new BedrockFailure(
        "MCP returned invalid resource contents.",
        "evidence_failure",
      );
    return toolResultContent({
      content: result.contents.map((resource) => ({
        type: "resource",
        resource,
      })) as Json[],
    });
  }
  const key = method === "resources/list" ? "resources" : "resourceTemplates";
  const entries = result[key];
  if (!Array.isArray(entries) || !entries.every(record))
    throw new BedrockFailure(
      "MCP returned an invalid resource list.",
      "evidence_failure",
    );
  return [{ json: result }];
}

function toolResultContent(result: Json): Array<Record<string, Json>> {
  const response = CallToolResultSchema.parse(result);
  const content: Array<Record<string, Json>> = [];
  for (const block of response.content) {
    if (block.type === "text") content.push({ text: block.text });
    else if (block.type === "image")
      content.push(imageContent(block.mimeType, block.data));
    else if (block.type === "audio")
      throw new BedrockFailure(
        "Bedrock Converse tool results do not support MCP audio content.",
        "unsupported_tool_content",
      );
    else {
      // Resource references and embedded text retain their URI and public metadata.
      const value = jsonSchema.parse(block) as Record<string, Json>;
      if (record(value.resource)) {
        const resource = value.resource;
        if (typeof resource.blob === "string") {
          if (
            typeof resource.mimeType === "string" &&
            resource.mimeType.startsWith("image/")
          )
            content.push(imageContent(resource.mimeType, resource.blob));
          else if (resource.mimeType === "application/pdf")
            content.push({
              document: {
                name: "MCP resource",
                format: "pdf",
                source: { bytes: resource.blob },
              },
            });
          else
            throw new BedrockFailure(
              "Bedrock cannot render this MCP binary resource type.",
              "unsupported_tool_content",
            );
          delete resource.blob;
        }
      }
      content.push({ json: value });
    }
  }
  // The SDK validates the envelope but drops columns named __proto__ when copying records.
  if (record(result) && result.structuredContent !== undefined)
    content.push({ json: jsonSchema.parse(result.structuredContent) });
  return content.length ? content : [{ text: "Tool returned no content." }];
}

function imageContent(mimeType: string, data: string): Record<string, Json> {
  const format = mimeType.replace(/^image\//, "");
  if (!["png", "jpeg", "gif", "webp"].includes(format))
    throw new BedrockFailure(
      `Bedrock cannot render MCP image content with MIME type ${mimeType}.`,
      "unsupported_tool_content",
    );
  return { image: { format, source: { bytes: data } } };
}
