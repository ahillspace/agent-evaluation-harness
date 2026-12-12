import { expect, it } from "vitest";
import type { Json } from "../contracts.js";
import { summarizeProviderActivity as summarizeActivity } from "./provider-activity.js";

const summarizeProviderActivity = (harness: string, transcript: Json) =>
  summarizeActivity(harness, transcript, ["tableau"]);

const claudeCall = (
  id: string,
  usage: Record<string, number>,
  content: Json[],
) => ({
  type: "assistant",
  message: { id, usage, content },
});

it("counts Claude model calls once per message and takes output from the result", () => {
  const first = {
    input_tokens: 3,
    cache_creation_input_tokens: 500,
    cache_read_input_tokens: 0,
    output_tokens: 1,
  };
  const second = {
    input_tokens: 2,
    cache_creation_input_tokens: 40,
    cache_read_input_tokens: 503,
    output_tokens: 7,
  };
  const activity = summarizeProviderActivity("claude", [
    { type: "system", subtype: "init" },
    claudeCall("msg_1", first, [{ type: "thinking", thinking: "..." }]),
    claudeCall("msg_1", first, [
      {
        type: "tool_use",
        id: "tool_1",
        name: "mcp__tableau__query-datasource",
      },
    ]),
    claudeCall("msg_1", first, [
      { type: "tool_use", id: "tool_2", name: "Read" },
    ]),
    {
      type: "user",
      message: {
        content: [
          {
            type: "tool_result",
            tool_use_id: "tool_1",
            is_error: true,
            content: [{ type: "text", text: "Input validation error: bad" }],
          },
          { type: "tool_result", tool_use_id: "tool_2", content: "ok" },
        ],
      },
    },
    claudeCall("msg_2", second, [
      {
        type: "tool_use",
        id: "tool_3",
        name: "mcp__answer__submit_answer",
      },
    ]),
    {
      type: "result",
      usage: {
        input_tokens: 5,
        cache_creation_input_tokens: 540,
        cache_read_input_tokens: 503,
        output_tokens: 90,
      },
    },
  ]);
  expect(activity).toEqual({
    tokens: {
      newInputTokens: 5,
      cacheWriteTokens: 540,
      cacheReadTokens: 503,
      outputTokens: 90,
    },
    modelCalls: [
      { newInputTokens: 3, cacheWriteTokens: 500, cacheReadTokens: 0 },
      { newInputTokens: 2, cacheWriteTokens: 40, cacheReadTokens: 503 },
    ],
    tools: [
      {
        name: "query-datasource",
        server: "tableau",
        source: "connection",
        error: "Input validation error: bad",
      },
      { name: "Read", source: "harness" },
      { name: "submit_answer", server: "answer", source: "harness" },
    ],
  });
});

it("leaves Claude token classes unreported when the result omits them", () => {
  const activity = summarizeProviderActivity("claude", [
    claudeCall("msg_1", { input_tokens: 4, output_tokens: 1 }, []),
    { type: "result", usage: { input_tokens: 4, output_tokens: 9 } },
  ]);
  expect(activity?.tokens).toEqual({ newInputTokens: 4, outputTokens: 9 });
  expect(activity?.modelCalls).toEqual([{ newInputTokens: 4 }]);
});

it("reports Codex cache writes and model calls as unreported", () => {
  const activity = summarizeProviderActivity("codex", [
    { type: "thread.started", thread_id: "thread" },
    {
      type: "item.started",
      item: {
        id: "item_1",
        type: "mcp_tool_call",
        server: "tableau",
        tool: "query-datasource",
        status: "in_progress",
      },
    },
    {
      type: "item.completed",
      item: {
        id: "item_1",
        type: "mcp_tool_call",
        server: "tableau",
        tool: "query-datasource",
        status: "failed",
        error: { message: "Could not authenticate user" },
      },
    },
    {
      type: "item.completed",
      item: {
        id: "item_2",
        type: "mcp_tool_call",
        server: "answer",
        tool: "submit_answer",
        status: "completed",
        result: { content: [{ type: "text", text: "Answer recorded." }] },
      },
    },
    {
      type: "turn.completed",
      usage: {
        input_tokens: 1000,
        cached_input_tokens: 600,
        output_tokens: 50,
      },
    },
  ]);
  expect(activity).toEqual({
    tokens: { newInputTokens: 400, cacheReadTokens: 600, outputTokens: 50 },
    tools: [
      {
        name: "query-datasource",
        server: "tableau",
        source: "connection",
        error: "Could not authenticate user",
      },
      { name: "submit_answer", server: "answer", source: "harness" },
    ],
  });
  expect(activity).not.toHaveProperty("modelCalls");
  expect(activity?.tokens).not.toHaveProperty("cacheWriteTokens");
});

it("counts each OpenCode step as one model call and deduplicates repeated steps", () => {
  const step = (id: string, input: number, read: number, write: number) => ({
    type: "step_finish",
    part: {
      id,
      type: "step-finish",
      tokens: {
        input,
        output: 10,
        reasoning: 5,
        cache: { read, write },
      },
    },
  });
  const activity = summarizeProviderActivity("opencode", [
    step("step_1", 100, 0, 900),
    {
      type: "tool_use",
      part: {
        type: "tool",
        callID: "call_1",
        tool: "tableau_query-datasource",
        state: { status: "error", error: "Unknown Field: Sales." },
      },
    },
    {
      type: "tool_use",
      part: {
        type: "tool",
        callID: "call_2",
        tool: "answer_submit_answer",
        state: { status: "completed", output: "Answer recorded." },
      },
    },
    step("step_2", 20, 1000, 30),
    step("step_2", 20, 1000, 30),
  ]);
  expect(activity).toEqual({
    tokens: {
      newInputTokens: 120,
      cacheWriteTokens: 930,
      cacheReadTokens: 1000,
      outputTokens: 30,
    },
    modelCalls: [
      { newInputTokens: 100, cacheWriteTokens: 900, cacheReadTokens: 0 },
      { newInputTokens: 20, cacheWriteTokens: 30, cacheReadTokens: 1000 },
    ],
    tools: [
      {
        name: "query-datasource",
        server: "tableau",
        source: "connection",
        error: "Unknown Field: Sales.",
      },
      { name: "submit_answer", server: "answer", source: "harness" },
    ],
  });
});

it("counts built-in Bedrock responses as model calls without inventing cache classes", () => {
  const activity = summarizeProviderActivity("bedrock", [
    { type: "usage", data: { inputTokens: 700, outputTokens: 20 } },
    {
      type: "tool.started",
      data: {
        server: "tableau",
        tool: "query-datasource",
        method: "tools/call",
        arguments: {},
      },
    },
    {
      type: "tool.completed",
      data: { isError: true, content: [{ type: "text", text: "Bad field" }] },
    },
    {
      type: "tool.started",
      data: {
        server: "tableau",
        tool: "list_resources",
        method: "resources/list",
      },
    },
    { type: "tool.completed", data: { resources: [] } },
    { type: "usage", data: { inputTokens: 900, outputTokens: 30 } },
  ]);
  expect(activity).toEqual({
    tokens: { newInputTokens: 1600, outputTokens: 50 },
    modelCalls: [
      { newInputTokens: 700, inputTokens: 700 },
      { newInputTokens: 900, inputTokens: 900 },
    ],
    tools: [
      {
        name: "query-datasource",
        server: "tableau",
        source: "connection",
        error: "Bad field",
      },
      { name: "list_resources", server: "tableau", source: "harness" },
    ],
  });
  const legacy = summarizeProviderActivity("bedrock", [
    { type: "tool.started", data: { tool: "submit_answer", arguments: {} } },
    { type: "usage", data: { inputTokens: 5, outputTokens: 1 } },
  ]);
  expect(legacy).not.toHaveProperty("tools");
});

it("bounds recorded tool error text", () => {
  const activity = summarizeProviderActivity("claude", [
    claudeCall("msg_1", { input_tokens: 1, output_tokens: 1 }, [
      { type: "tool_use", id: "t", name: "mcp__tableau__query-datasource" },
    ]),
    {
      type: "user",
      message: {
        content: [
          {
            type: "tool_result",
            tool_use_id: "t",
            is_error: true,
            content: "x".repeat(10_000),
          },
        ],
      },
    },
  ]);
  expect(activity?.tools?.[0]?.error).toHaveLength(2000);
});

it("returns nothing for unsupported harnesses or malformed transcripts", () => {
  expect(summarizeProviderActivity("gemini", [])).toBeUndefined();
  expect(summarizeProviderActivity("claude", { lines: [] })).toBeUndefined();
});

it("keeps native resource calls separate from configured connection calls", () => {
  const native = summarizeProviderActivity("codex", [
    {
      type: "item.completed",
      item: {
        id: "native",
        type: "mcp_tool_call",
        server: "codex",
        tool: "list_mcp_resources",
        status: "completed",
        result: { resources: [] },
      },
    },
  ]);
  expect(native?.tools?.[0]?.source).toBe("harness");
  const unknown = summarizeProviderActivity("opencode", [
    {
      type: "tool_use",
      part: {
        type: "tool",
        callID: "native",
        tool: "read_mcp_resource",
        state: {
          status: "error",
          error: 'No tool named "read_mcp_resource" is currently available',
        },
      },
    },
  ]);
  expect(unknown?.tools?.[0]).toMatchObject({
    name: "read_mcp_resource",
    source: "harness",
  });
});
it("decodes serialized Bedrock JSON-RPC tool failures", () => {
  const activity = summarizeProviderActivity("bedrock", [
    {
      type: "tool.started",
      data: {
        server: "tableau",
        tool: "query-datasource",
        method: "tools/call",
      },
    },
    {
      type: "tool.completed",
      data: {
        isError: true,
        content: [
          {
            type: "text",
            text: JSON.stringify({
              code: -32602,
              message: "Input validation error: missing query",
            }),
          },
        ],
      },
    },
  ]);
  expect(activity?.tools?.[0]?.error).toBe(
    "Input validation error: missing query",
  );
});

it("counts Codex MCP result errors without treating ordinary text as a rejection", () => {
  const transcript = [true, false].map((isError) => ({
    type: "item.completed",
    item: {
      type: "mcp_tool_call",
      server: "tableau",
      id: String(isError),
      tool: "query",
      result: {
        isError,
        content: [{ type: "text", text: "Input validation error: bad" }],
      },
    },
  }));
  const tools = summarizeProviderActivity("codex", transcript)?.tools;
  expect(tools?.[0]?.error).toBe("Input validation error: bad");
  expect(tools?.[1]?.error).toBeUndefined();
});

it("only recovers Claude tool activity from text when metering alone conflicts", () => {
  const raw = JSON.stringify(
    claudeCall("m", { input_tokens: 1 }, [
      { type: "tool_use", id: "a", name: "Read" },
    ]),
  );
  const packet = raw.replace(
    '"input_tokens":1',
    '"input_tokens":3,"input_tokens":1',
  );
  const bad = packet.replace('"id":"a"', '"id":"a","id":"b"');
  const error =
    '{"type":"user","usage":{},"usage":{},"message":{"content":[{"type":"tool_result","tool_use_id":"a","is_error":false,"is_error":true,"content":"bad"}]}}';
  const activity = summarizeProviderActivity("claude", [
    packet,
    bad,
    error,
    raw.replace('"a"', '"c"'),
    "{invalid",
    "null",
  ]);
  expect(activity).toEqual({
    tokens: {},
    modelCalls: [],
    tools: [{ name: "Read", source: "harness" }],
  });
});
