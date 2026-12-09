import type {
  Json,
  PromptTokenClasses,
  ProviderActivity,
  ProviderToolCall,
  TokenClasses,
} from "../contracts.js";
import { harnessBridges } from "./harness.js";

const maxErrorLength = 2000;

type Line = Record<string, unknown>;
const record = (value: unknown): value is Line =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const tokens = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
const defined = <T extends object>(value: T): T =>
  Object.fromEntries(
    Object.entries(value).filter(([, item]) => item !== undefined),
  ) as T;

/** Sums each class only while every contribution reports it. */
class ClassTotals {
  private readonly totals = new Map<keyof TokenClasses, number | null>();
  add(classes: TokenClasses) {
    for (const key of [
      "newInputTokens",
      "cacheWriteTokens",
      "cacheReadTokens",
      "outputTokens",
    ] as const) {
      const current = this.totals.get(key);
      const value = classes[key];
      this.totals.set(
        key,
        value === undefined || current === null ? null : (current ?? 0) + value,
      );
    }
  }
  value(): TokenClasses {
    return Object.fromEntries(
      [...this.totals].filter(
        (entry): entry is [keyof TokenClasses, number] =>
          entry[1] !== null && Number.isSafeInteger(entry[1]),
      ),
    );
  }
}

function bounded(text: string) {
  return text.slice(0, maxErrorLength);
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content))
    return content
      .map((block) =>
        record(block) && typeof block.text === "string" ? block.text : "",
      )
      .filter(Boolean)
      .join("\n");
  return "";
}

function tool(
  server: string | undefined,
  name: string,
  harnessOwned: boolean,
): ProviderToolCall {
  return {
    name,
    ...(server === undefined ? {} : { server }),
    source:
      harnessOwned || server === undefined || harnessBridges.has(server)
        ? "harness"
        : "connection",
  };
}

/**
 * Claude Code stream-json repeats an assistant line for each content block of
 * one model call, so calls are distinct message IDs. Per-line output counts are
 * streaming snapshots; the result line reports the invocation's output.
 */
function claude(lines: Line[]): ProviderActivity {
  const calls = new Map<string, PromptTokenClasses>();
  const tools = new Map<string, ProviderToolCall>();
  const totals = new ClassTotals();
  for (const line of lines) {
    const message = record(line.message) ? line.message : undefined;
    if (
      line.type === "assistant" &&
      typeof message?.id === "string" &&
      record(message.usage) &&
      !calls.has(message.id)
    )
      calls.set(
        message.id,
        defined({
          newInputTokens: tokens(message.usage.input_tokens),
          cacheWriteTokens: tokens(message.usage.cache_creation_input_tokens),
          cacheReadTokens: tokens(message.usage.cache_read_input_tokens),
        }),
      );
    if (line.type === "result" && record(line.usage))
      totals.add({
        newInputTokens: tokens(line.usage.input_tokens),
        cacheWriteTokens: tokens(line.usage.cache_creation_input_tokens),
        cacheReadTokens: tokens(line.usage.cache_read_input_tokens),
        outputTokens: tokens(line.usage.output_tokens),
      });
    for (const block of Array.isArray(message?.content)
      ? message.content
      : []) {
      if (!record(block)) continue;
      if (
        line.type === "assistant" &&
        block.type === "tool_use" &&
        typeof block.id === "string" &&
        typeof block.name === "string" &&
        !tools.has(block.id)
      ) {
        const [prefix, server, ...rest] = block.name.split("__");
        tools.set(
          block.id,
          prefix === "mcp" && server && rest.length
            ? tool(server, rest.join("__"), false)
            : tool(undefined, block.name, true),
        );
      }
      if (
        line.type === "user" &&
        block.type === "tool_result" &&
        block.is_error === true &&
        typeof block.tool_use_id === "string"
      ) {
        const call = tools.get(block.tool_use_id);
        if (call) call.error = bounded(contentText(block.content));
      }
    }
  }
  return {
    tokens: totals.value(),
    modelCalls: [...calls.values()],
    tools: [...tools.values()],
  };
}

/** Codex reports inclusive input with cached input as a subset, per turn rather than per model call. */
function codex(lines: Line[]): ProviderActivity {
  const tools = new Map<string, ProviderToolCall>();
  const totals = new ClassTotals();
  for (const line of lines) {
    if (line.type === "turn.completed" && record(line.usage)) {
      const input = tokens(line.usage.input_tokens);
      const cached = tokens(line.usage.cached_input_tokens);
      totals.add({
        newInputTokens:
          input !== undefined && cached !== undefined && cached <= input
            ? input - cached
            : undefined,
        cacheReadTokens:
          input !== undefined && cached !== undefined && cached <= input
            ? cached
            : undefined,
        outputTokens: tokens(line.usage.output_tokens),
      });
    }
    const item = record(line.item) ? line.item : undefined;
    if (
      (line.type !== "item.started" && line.type !== "item.completed") ||
      item?.type !== "mcp_tool_call" ||
      typeof item.id !== "string" ||
      typeof item.tool !== "string"
    )
      continue;
    const call =
      tools.get(item.id) ??
      tool(
        typeof item.server === "string" ? item.server : undefined,
        item.tool,
        false,
      );
    tools.set(item.id, call);
    if (line.type === "item.completed" && item.status === "failed") {
      const error = record(item.error) ? item.error.message : undefined;
      call.error = bounded(
        typeof error === "string"
          ? error
          : record(item.result)
            ? contentText(item.result.content)
            : "",
      );
    }
  }
  return { tokens: totals.value(), tools: [...tools.values()] };
}

/** OpenCode records one step per model request and names MCP tools `<server>_<tool>`. */
function opencode(lines: Line[]): ProviderActivity {
  const steps = new Map<string, TokenClasses>();
  const tools = new Map<string, ProviderToolCall>();
  for (const line of lines) {
    const part = record(line.part) ? line.part : undefined;
    if (!part) continue;
    if (
      line.type === "step_finish" &&
      typeof part.id === "string" &&
      record(part.tokens) &&
      !steps.has(part.id)
    ) {
      const usage = part.tokens;
      const cache = record(usage.cache) ? usage.cache : {};
      const output = tokens(usage.output),
        reasoning = tokens(usage.reasoning);
      steps.set(
        part.id,
        defined({
          newInputTokens: tokens(usage.input),
          cacheWriteTokens: tokens(cache.write),
          cacheReadTokens: tokens(cache.read),
          outputTokens:
            output !== undefined && reasoning !== undefined
              ? output + reasoning
              : undefined,
        }),
      );
    }
    const id = typeof part.callID === "string" ? part.callID : part.id;
    if (
      line.type !== "tool_use" ||
      part.type !== "tool" ||
      typeof id !== "string" ||
      typeof part.tool !== "string"
    )
      continue;
    // Bridge names never contain an underscore, so the first one ends the server.
    const separator = part.tool.indexOf("_");
    const server = separator > 0 ? part.tool.slice(0, separator) : undefined;
    const call =
      tools.get(id) ??
      (server && server !== "opencode"
        ? tool(server, part.tool.slice(separator + 1), false)
        : tool(undefined, part.tool, true));
    tools.set(id, call);
    const state = record(part.state) ? part.state : undefined;
    if (state?.status === "error")
      call.error = bounded(
        typeof state.error === "string" ? state.error : contentText(state),
      );
  }
  const totals = new ClassTotals();
  for (const step of steps.values()) totals.add(step);
  return {
    tokens: totals.value(),
    modelCalls: [...steps.values()].map(
      ({ outputTokens: _output, ...prompt }) => prompt,
    ),
    tools: [...tools.values()],
  };
}

/**
 * The built-in Bedrock runtime records one usage event per Converse response
 * and runs tools one at a time, so each completion belongs to the latest start.
 */
function bedrock(lines: Line[]): ProviderActivity {
  const calls: TokenClasses[] = [];
  const tools: ProviderToolCall[] = [];
  let identified = true;
  let open: ProviderToolCall | undefined;
  for (const line of lines) {
    const data = record(line.data) ? line.data : undefined;
    if (line.type === "usage" && data)
      calls.push(
        defined({
          newInputTokens: tokens(data.inputTokens),
          outputTokens: tokens(data.outputTokens),
        }),
      );
    if (line.type === "tool.started" && typeof data?.tool === "string") {
      if (typeof data.server !== "string") identified = false;
      open = tool(
        typeof data.server === "string" ? data.server : undefined,
        data.tool,
        data.method !== "tools/call",
      );
      tools.push(open);
    }
    if (line.type === "tool.completed" && open) {
      if (data?.isError === true)
        open.error = bounded(contentText(data.content));
      open = undefined;
    }
  }
  const totals = new ClassTotals();
  for (const call of calls) totals.add(call);
  return {
    tokens: totals.value(),
    modelCalls: calls.map(({ outputTokens: _output, ...prompt }) => prompt),
    ...(identified ? { tools } : {}),
  };
}

const readers: Record<string, (lines: Line[]) => ProviderActivity> = {
  claude,
  codex,
  opencode,
  bedrock,
};

/** Recovers provider-neutral activity from a sealed provider transcript. */
export function summarizeProviderActivity(
  harness: string,
  transcript: Json,
): ProviderActivity | undefined {
  const read = Object.hasOwn(readers, harness) ? readers[harness] : undefined;
  if (!read || !Array.isArray(transcript)) return undefined;
  return read((transcript as unknown[]).filter(record));
}
