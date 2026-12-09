import { createHash, randomUUID } from "node:crypto";
import { readFile, writeFile, rename } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import type { AgentConfig, Json, RuntimeEvent } from "../contracts.js";
import { jsonSchema } from "../contracts.js";
import { validateModelSettings } from "../contracts/model-settings.js";
import { createHarnessBridges, record } from "./harness.js";
import type { McpBinding } from "./connections.js";
import { McpRequestError, McpSession } from "./mcp-session.js";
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
const responseSchema = z.object({
  output: z.object({ message: messageSchema }),
  stopReason: z.string(),
  usage: z.object({
    inputTokens: z.number().int().nonnegative(),
    outputTokens: z.number().int().nonnegative(),
  }),
});
export class BedrockFailure extends Error {
  usage?: { inputTokens: number; outputTokens: number };
  toolActivity = false;
  constructor(
    message: string,
    readonly code: string,
    readonly status?: number,
  ) {
    super(message);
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
  const filename = path.join(input.directory, "bedrock-conversation.json");
  let state: z.infer<typeof conversationSchema> = {
    id: randomUUID(),
    fingerprint,
    pending: false,
    messages: [],
  };
  if (input.conversationId) {
    try {
      state = conversationSchema.parse(
        JSON.parse(await readFile(filename, "utf8")),
      );
    } catch {
      throw new BedrockFailure(
        "The saved Bedrock conversation is unavailable.",
        "continuity_failed",
      );
    }
    if (
      state.id !== input.conversationId ||
      state.fingerprint !== fingerprint ||
      state.pending
    )
      throw new BedrockFailure(
        "The Bedrock conversation cannot resume with changed settings or an unresolved invocation.",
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
  let toolCalls = 0;
  let bytes = 0,
    inputTokens = 0,
    outputTokens = 0,
    toolActivity = false;
  let completed:
    | {
        text: string;
        conversationId: string;
        transcript: Json[];
        usage: { inputTokens: number; outputTokens: number };
        cleanup: "complete" | "unavailable";
      }
    | undefined;
  const emit = (event: RuntimeEvent) => {
    const encoded = input.sanitize(JSON.stringify(event));
    bytes += Buffer.byteLength(encoded);
    if (bytes > (input.maxOutputBytes ?? 4_000_000))
      throw new BedrockFailure(
        "The invocation exceeded its output limit.",
        "output_limit",
      );
    const safe = JSON.parse(encoded) as RuntimeEvent;
    transcript.push(safe as unknown as Json);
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
  const execute = async () => {
    try {
      for (const bridge of bridges) {
        const client = new McpSession(input.supervisor, {
          executable: bridge.command,
          args: bridge.args,
          env,
          cwd: input.directory,
          timeoutMs: input.timeoutMs,
          signal: input.signal,
          processLimit: 5,
          maxOutputBytes: input.maxOutputBytes ?? 4_000_000,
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
        let cursor: string | undefined;
        const seen = new Set<string>();
        do {
          const page = await client.request(
            "tools/list",
            cursor ? { cursor } : {},
          );
          if (!record(page) || !Array.isArray(page.tools))
            throw new BedrockFailure(
              "MCP returned an invalid tool catalog.",
              "infrastructure_failure",
            );
          for (const tool of page.tools) {
            if (
              !record(tool) ||
              typeof tool.name !== "string" ||
              (bridge.tools.length > 0 && !bridge.tools.includes(tool.name))
            )
              continue;
            registerTool(client, bridge.name, {
              name: tool.name,
              description: String(tool.description ?? tool.name),
              inputSchema: jsonSchema.parse(tool.inputSchema),
            });
          }
          cursor =
            typeof page.nextCursor === "string" ? page.nextCursor : undefined;
          if (cursor) {
            if (seen.has(cursor) || seen.size >= 20)
              throw new BedrockFailure(
                "MCP tool catalog pagination did not complete.",
                "infrastructure_failure",
              );
            seen.add(cursor);
          }
        } while (cursor);
      }
      state.messages.push({ role: "user", content: [{ text: input.prompt }] });
      await save();
      emit({
        type: "conversation.created",
        message: "Bedrock conversation established.",
        data: { conversationId: state.id },
      });
      for (let turn = 0; turn < settings.maxTurns; turn++) {
        input.signal.throwIfAborted();
        state.pending = true;
        await save();
        const response = await fetch(url, {
          method: "POST",
          redirect: "error",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${input.env.AWS_BEARER_TOKEN_BEDROCK}`,
          },
          signal: input.signal,
          body: input.sanitize(
            JSON.stringify({
              system: [
                { text: input.agent.systemPrompt },
                ...serverInstructions.map((text) => ({ text })),
              ],
              messages: state.messages,
              inferenceConfig: {
                maxTokens: settings.maxOutputTokens ?? 4096,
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
            }),
          ),
        });
        if (!response.ok) {
          await response.body?.cancel();
          throw new BedrockFailure(
            `Bedrock rejected the request (HTTP ${response.status}).`,
            "infrastructure_failure",
            response.status,
          );
        }
        const reader = response.body?.getReader();
        if (!reader)
          throw new BedrockFailure(
            "Bedrock returned an empty response.",
            "evidence_failure",
          );
        const chunks: Uint8Array[] = [];
        let size = 0;
        try {
          while (true) {
            const chunk = await reader.read();
            if (chunk.done) break;
            size += chunk.value.byteLength;
            if (size > (input.maxOutputBytes ?? 4_000_000))
              throw new BedrockFailure(
                "Bedrock response exceeds the output limit.",
                "output_limit",
              );
            chunks.push(chunk.value);
          }
        } finally {
          await reader.cancel();
        }
        const body = responseSchema.parse(
          JSON.parse(input.sanitize(Buffer.concat(chunks).toString("utf8"))),
        );
        if (body.output.message.role !== "assistant")
          throw new BedrockFailure(
            "Bedrock returned an invalid assistant message.",
            "evidence_failure",
          );
        inputTokens += body.usage.inputTokens;
        outputTokens += body.usage.outputTokens;
        emit({
          type: "usage",
          message: "Bedrock response completed.",
          data: body.usage,
        });
        state.messages.push(body.output.message);
        const text = body.output.message.content
          .filter((block) => typeof block.text === "string")
          .map((block) => block.text)
          .join("\n");
        if (text) emit({ type: "message", message: text });
        const calls = body.output.message.content.filter((block) =>
          record(block.toolUse),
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
          completed = {
            text,
            conversationId: state.id,
            transcript,
            usage: { inputTokens, outputTokens },
            cleanup: "complete",
          };
          return completed;
        }
        const results: Message["content"] = [];
        for (const block of calls) {
          if (++toolCalls > settings.maxTurns)
            throw new BedrockFailure(
              "The configured tool call limit was reached.",
              "target_failure",
            );
          const call = block.toolUse as Record<string, Json>;
          const tool =
            typeof call.name === "string" ? tools.get(call.name) : undefined;
          if (
            !tool ||
            typeof call.toolUseId !== "string" ||
            !record(call.input)
          )
            throw new BedrockFailure(
              "Bedrock requested an unconfigured or invalid tool.",
              "target_failure",
            );
          toolActivity = true;
          emit({
            type: "tool.started",
            message: tool.name,
            data: {
              server: tool.server,
              tool: tool.name,
              method: tool.method,
              arguments: call.input,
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
                      arguments: call.input as Record<string, Json>,
                    }
                  : (call.input as Record<string, Json>),
              ),
            );
          } catch (error) {
            if (!(error instanceof McpRequestError)) throw error;
            result = {
              isError: true,
              content: [{ type: "text", text: JSON.stringify(error.rpcError) }],
            };
          }
          emit({ type: "tool.completed", message: tool.name, data: result });
          results.push({
            toolResult: {
              toolUseId: call.toolUseId,
              content:
                tool.method === "tools/call" ||
                (record(result) && result.isError)
                  ? toolResultContent(result)
                  : resourceResultContent(tool.method, result),
              status: record(result) && result.isError ? "error" : "success",
            },
          });
        }
        state.messages.push({ role: "user", content: results });
        await save();
      }
      throw new BedrockFailure(
        "The configured model turn limit was reached.",
        "target_failure",
      );
    } catch (error) {
      const failure =
        error instanceof BedrockFailure
          ? error
          : new BedrockFailure(
              error instanceof z.ZodError
                ? "The provider or tool response failed validation."
                : "The Bedrock transport or tool invocation did not complete.",
              error instanceof z.ZodError
                ? "evidence_failure"
                : "infrastructure_failure",
            );
      failure.usage = { inputTokens, outputTokens };
      failure.toolActivity = toolActivity;
      failure.message = input.sanitize(failure.message);
      throw failure;
    }
  };
  let failure: unknown;
  let failedExecution = false;
  try {
    await execute();
  } catch (error) {
    failure = error;
    failedExecution = true;
  }
  const settled = await Promise.allSettled(
    clients.map((client) => client.close()),
  );
  const failed = settled.find((result) => result.status === "rejected");
  if (failed?.status === "rejected") {
    if (completed) completed.cleanup = "unavailable";
    else {
      const cleanupFailure = new BedrockFailure(
        "MCP cleanup could not be confirmed.",
        "cleanup_failed",
      );
      cleanupFailure.usage = { inputTokens, outputTokens };
      cleanupFailure.toolActivity = toolActivity;
      throw cleanupFailure;
    }
  }
  if (failedExecution) throw failure;
  if (!completed)
    throw new BedrockFailure("Bedrock did not complete.", "target_failure");
  return completed;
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
  const value = { ...result };
  delete value._meta;
  return [{ json: jsonSchema.parse(value) }];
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
      delete value._meta;
      if (record(value.resource)) {
        const resource = value.resource;
        delete resource._meta;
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
  if (response.structuredContent !== undefined)
    content.push({ json: jsonSchema.parse(response.structuredContent) });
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
