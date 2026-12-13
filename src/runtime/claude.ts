import { duplicateJsonMembers } from "../contracts/json-members.js";
import path from "node:path";
import type { Json, RuntimeEvent } from "../contracts.js";
import type { ProcessSpec } from "./process-supervisor.js";
import { receiptContent, recordedAnswerReceipt } from "./mcp-receipts.js";

/**
 * Translates materialized model connection variables into the variables
 * Claude Code reads. A Bedrock connection selects Claude Code's Bedrock
 * provider; its bearer key authenticates directly, so AWS signing is unused.
 */
function claudeProviderEnvironment(
  materialized: Record<string, string>,
): Record<string, string> {
  const { AMAZON_BEDROCK_BASE_URL: bedrockEndpoint, ...env } = materialized;
  if (env.ANTHROPIC_BASE_URL)
    env.ANTHROPIC_BASE_URL = env.ANTHROPIC_BASE_URL.replace(/\/v1\/?$/, "");
  if (!env.AWS_BEARER_TOKEN_BEDROCK) return env;
  return {
    ...env,
    CLAUDE_CODE_USE_BEDROCK: "1",
    ...(bedrockEndpoint ? { ANTHROPIC_BEDROCK_BASE_URL: bedrockEndpoint } : {}),
  };
}
/**
 * Selects the Claude Code built-in tools for `--tools`. With MCP bridges,
 * Claude keeps native resource access and file-backed MCP results; restricted
 * Read permits this session's result files, not unrelated outside paths.
 * When the agent enables MCP tool search, which Claude Code performs through
 * its ToolSearch built-in, that tool is added too. No shell, web, agent, or
 * other built-in becomes reachable. ToolSearch only loads deferred MCP tool
 * definitions; `dontAsk` still denies calls outside `--allowedTools`.
 */
function claudeBuiltinTools(
  hasBridges: boolean,
  environment: Record<string, string> = {},
): string {
  const toolSearch =
    environment.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS === "1"
      ? "false"
      : (environment.ENABLE_TOOL_SEARCH ?? "false");
  return [
    ...(hasBridges
      ? [
          "Read",
          "ListMcpResourcesTool",
          "ReadMcpResourceTool",
          "ReadMcpResourceDirTool",
        ]
      : []),
    ...(/^(?:true|auto(?::\d+)?)$/.test(toolSearch) ? ["ToolSearch"] : []),
  ].join(",");
}
interface Bridge {
  name: string;
  command: string;
  args: string[];
  tools: string[];
}

// Claude normalizes MCP action names before checking permissions.
// The bridge still filters and dispatches the original tool IDs.
export function claudeToolNames(tools: string[]): string[] {
  const names = [...new Set(tools)].map((tool) =>
    tool.replace(/[^a-zA-Z0-9_-]/g, "_"),
  );
  if (new Set(names).size !== names.length)
    throw new Error(
      "Multiple selected tools map to the same Claude tool name. Select only one of them.",
    );
  return names;
}

export function claudeCommand(input: {
  cwd: string;
  prompt: string;
  model: string;
  maxTurns: number;
  reasoningEffort?: string;
  env: Record<string, string>;
  environment?: Record<string, string>;
  bridges: Bridge[];
  conversationId?: string;
  persistent: boolean;
}): ProcessSpec {
  const env = { ...input.environment, ...claudeProviderEnvironment(input.env) };
  const servers = Object.fromEntries(
    input.bridges.map((bridge) => [
      bridge.name,
      { type: "stdio", command: bridge.command, args: bridge.args },
    ]),
  );
  // An empty tool list on a materialized bridge means all its tools. With
  // no selection the connection has no bridge at all.
  const allowed = input.bridges.flatMap((bridge) =>
    (bridge.tools.length ? claudeToolNames(bridge.tools) : ["*"]).map(
      (tool) => `mcp__${bridge.name}__${tool}`,
    ),
  );
  return {
    executable: "claude",
    cwd: input.cwd,
    env,
    input: input.prompt,
    args: [
      "--print",
      "--verbose",
      "--output-format",
      "stream-json",
      "--restricted",
      "--setting-sources",
      "",
      "--settings",
      JSON.stringify({ disableAllHooks: true, autoMemoryEnabled: false }),
      "--tools",
      claudeBuiltinTools(input.bridges.length > 0, env),
      "--permission-mode",
      "dontAsk",
      "--strict-mcp-config",
      "--mcp-config",
      JSON.stringify({ mcpServers: servers }),
      ...(allowed.length ? ["--allowedTools", allowed.join(",")] : []),
      "--model",
      input.model,
      "--max-turns",
      // Claude counts the final text response as a model turn. The runtime
      // separately enforces the configured number of completed tool calls.
      String(input.maxTurns + (input.bridges.length ? 1 : 0)),
      "--system-prompt-file",
      path.join(input.cwd, "instructions.txt"),
      ...(input.reasoningEffort ? ["--effort", input.reasoningEffort] : []),
      ...(input.conversationId ? ["--resume", input.conversationId] : []),
      ...(input.persistent ? [] : ["--no-session-persistence"]),
    ],
  };
}
const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

// Only metering can be discarded without weakening the receipt checks.
// A nested tool argument named "usage" is not provider metering.
export function claudeConflicts(line: string) {
  let metering = false,
    controls = false;
  for (const [root, field] of duplicateJsonMembers(line)) {
    // A repeated packet type can conceal a usage report.
    if (root === "type" && field === undefined)
      return { controls: true, metering: true };
    if (
      root === "usage" ||
      root === "modelUsage" ||
      root === "total_cost_usd" ||
      (root === "message" && field === "usage")
    )
      metering = true;
    else controls = true;
  }
  return { metering, controls };
}

function isClaudeRepeatReceipt(block: unknown): boolean {
  return (
    record(block) &&
    block.type === "tool_result" &&
    block.is_error === true &&
    receiptContent(block.content)
  );
}

export function onlyClaudeRepeatReceipts(content: unknown): boolean {
  return (
    Array.isArray(content) &&
    content.length > 0 &&
    content.every(isClaudeRepeatReceipt)
  );
}

// An immutable receipt is free, but Claude still counts its model turn.
// Only excuse that native limit when every tool call settled and the final
// turn exclusively repeated an already acknowledged submission.
export function claudeReceiptAtLimit(transcript: Json[]): boolean {
  const result = transcript.at(-1);
  if (
    !record(result) ||
    result.type !== "result" ||
    result.is_error !== true ||
    result.subtype !== "error_max_turns" ||
    result.terminal_reason !== "max_turns" ||
    result.stop_reason !== "tool_use" ||
    result.api_error_status != null ||
    (Array.isArray(result.errors) && result.errors.length > 1)
  )
    return false;

  const calls = new Map<string, "tool" | "answer" | "repeat" | "done">();
  let recorded = false;
  let receipt = false;
  for (const line of transcript.slice(0, -1)) {
    if (!record(line) || line.type === "result" || line.type === "error")
      return false;
    if (line.type !== "assistant" && line.type !== "user") continue;
    if (!record(line.message) || !Array.isArray(line.message.content))
      return false;
    if (line.type === "assistant") receipt = false;
    else if (recorded && !onlyClaudeRepeatReceipts(line.message.content))
      return false;
    for (const block of line.message.content) {
      if (!record(block)) return false;
      if (block.type === "tool_use") {
        const answer = block.name === "mcp__answer__submit_answer";
        if (
          line.type !== "assistant" ||
          typeof block.id !== "string" ||
          !block.id ||
          calls.has(block.id) ||
          (recorded && !answer)
        )
          return false;
        calls.set(block.id, recorded ? "repeat" : answer ? "answer" : "tool");
      } else if (block.type === "tool_result") {
        const id = block.tool_use_id;
        if (line.type !== "user" || typeof id !== "string") return false;
        const call = calls.get(id);
        if (!call || call === "done") return false;
        calls.set(id, "done");
        if (recorded) {
          if (call !== "repeat") return false;
          receipt = true;
        } else if (
          call === "answer" &&
          !block.is_error &&
          receiptContent(block.content, recordedAnswerReceipt)
        ) {
          recorded = true;
        }
      }
    }
  }
  return receipt && [...calls.values()].every((state) => state === "done");
}

export function claudeEvent(
  raw: Record<string, unknown>,
): RuntimeEvent | undefined {
  if (raw.type === "result") {
    if (raw.is_error) {
      const status = raw.api_error_status;
      return {
        type: "error",
        message: Array.isArray(raw.errors)
          ? raw.errors.map(String).join("; ")
          : String(raw.result ?? raw.subtype ?? "Claude failed."),
        ...(raw.terminal_reason === "api_error" &&
        typeof status === "number" &&
        Number.isInteger(status) &&
        status >= 400 &&
        status <= 599
          ? { data: { statusCode: status } }
          : {}),
      };
    }
    return {
      type: "usage",
      message: "Provider turn completed.",
      data: {
        ...(record(raw.usage) ? raw.usage : {}),
        cost: raw.total_cost_usd ?? null,
      } as Json,
    };
  }
  const content =
    record(raw.message) && Array.isArray(raw.message.content)
      ? raw.message.content.filter(record)
      : [];
  const tools = content.filter(
    (block) => block.type === "tool_use" || block.type === "tool_result",
  );
  if (tools.length)
    return {
      type: raw.type === "assistant" ? "tool.started" : "tool.completed",
      message: tools
        .map((tool) => String(tool.name ?? tool.tool_use_id ?? "tool"))
        .join(", "),
      data: raw as Json,
    };
  const text = content
    .filter((block) => block.type === "text")
    .map((block) => String(block.text ?? ""))
    .join("");
  if (text && raw.type === "assistant")
    return { type: "message", message: text, data: raw as Json };
  if (raw.type === "system")
    return {
      type: "provider.event",
      message: String(raw.subtype ?? "Claude session"),
      data: raw as Json,
    };
  return undefined;
}
