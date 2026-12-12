import { expect, it } from "vitest";
import { buildHarnessCommand, normalizeEvent } from "./harness.js";
import { toolEventRejected } from "./execution-failure.js";
import { normalizeHarnessUsage } from "./usage.js";
const agent = {
  harness: "claude",
  model: "sonnet",
  systemPrompt: "Only configured instructions",
  settings: { maxTurns: 8 },
  tools: [],
  connections: [],
};
const tableau = {
  name: "tableau",
  command: "tableau-mcp",
  args: [],
  env: {},
  tools: ["query-datasource"],
};
function targetArgs(environment?: Record<string, string>): string[] {
  return buildHarnessCommand({
    agent: {
      ...agent,
      settings: { maxTurns: 8, ...(environment ? { environment } : {}) },
    },
    cwd: "/isolated",
    prompt: "question",
    mcp: [tableau],
    role: "target",
    timeoutMs: 30_000,
  }).args;
}
function flag(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index === -1 ? undefined : args[index + 1];
}
const nativeResourceTools = [
  "Read",
  "ListMcpResourcesTool",
  "ReadMcpResourceTool",
  "ReadMcpResourceDirTool",
];
it.each(["true", "auto", "auto:30"])(
  "adds only the ToolSearch built-in when ENABLE_TOOL_SEARCH is %s",
  (value) => {
    const args = targetArgs({ ENABLE_TOOL_SEARCH: value });
    expect(flag(args, "--tools")?.split(",")).toEqual([
      ...nativeResourceTools,
      "ToolSearch",
    ]);
    expect(args.filter((arg) => arg === "--tools")).toHaveLength(1);
    expect(flag(args, "--allowedTools")?.split(",")).toEqual([
      "mcp__tableau__query-datasource",
      "mcp__answer__submit_answer",
    ]);
  },
);
it.each([
  ["unset", undefined],
  ["false", { ENABLE_TOOL_SEARCH: "false" }],
  ["set without tool search", { DISABLE_PROMPT_CACHING: "1" }],
])(
  "keeps ToolSearch off and only native MCP result tools on when tool search is %s",
  (_label, environment) => {
    const args = targetArgs(environment);
    expect(flag(args, "--tools")?.split(",")).toEqual(nativeResourceTools);
    expect(args).not.toContain("ToolSearch");
  },
);
it("never exposes a shell, web, agent, or other unrestricted built-in tool, even with tool search enabled", () => {
  for (const environment of [
    undefined,
    { ENABLE_TOOL_SEARCH: "false" },
    { ENABLE_TOOL_SEARCH: "true" },
    { ENABLE_TOOL_SEARCH: "auto:0" },
  ]) {
    const args = targetArgs(environment);
    const builtins = flag(args, "--tools")!.split(",").filter(Boolean);
    expect(
      builtins.every((tool) =>
        [...nativeResourceTools, "ToolSearch"].includes(tool),
      ),
      `--tools ${JSON.stringify(builtins)}`,
    ).toBe(true);
    expect(args).toContain("--restricted");
    expect(args).toContain("--strict-mcp-config");
    expect(flag(args, "--permission-mode")).toBe("dontAsk");
    expect(
      flag(args, "--allowedTools")!
        .split(",")
        .every((tool) => tool.startsWith("mcp__")),
    ).toBe(true);
    expect(args).not.toContain("--add-dir");
    expect(args).not.toContain("--dangerously-skip-permissions");
    expect(args).not.toContain("--disallowedTools");
  }
});
it("records ToolSearch discovery as ordinary tool activity that is neither rejected nor an answer", () => {
  const call = normalizeEvent("claude", {
    type: "assistant",
    session_id: "session",
    message: {
      role: "assistant",
      content: [
        {
          type: "tool_use",
          id: "toolu_search",
          name: "ToolSearch",
          input: { query: "select:mcp__tableau__query-datasource" },
        },
      ],
    },
  });
  const result = normalizeEvent("claude", {
    type: "user",
    session_id: "session",
    message: {
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: "toolu_search",
          content: [
            {
              type: "tool_reference",
              tool_name: "mcp__tableau__query-datasource",
            },
          ],
        },
      ],
    },
    tool_use_result: {
      matches: ["mcp__tableau__query-datasource"],
      query: "select:mcp__tableau__query-datasource",
      total_deferred_tools: 1,
    },
  });
  expect(call).toMatchObject({ type: "tool.started", message: "ToolSearch" });
  expect(result).toMatchObject({
    type: "tool.completed",
    message: "toolu_search",
  });
  for (const event of [call!, result!]) {
    expect(event.type).not.toBe("message");
    expect(toolEventRejected(event)).toBe(false);
  }
});
it("isolates Claude builtins and resumes the exact researcher conversation", () => {
  const command = buildHarnessCommand({
    agent,
    cwd: "/isolated",
    prompt: "question",
    mcp: [],
    role: "researcher",
    timeoutMs: 30_000,
    conversationId: "session",
  });
  expect(command.executable).toBe("claude");
  expect(command.args).toContain("--restricted");
  expect(command.args).toContain("--strict-mcp-config");
  expect(
    command.args.slice(
      command.args.indexOf("--tools"),
      command.args.indexOf("--tools") + 2,
    ),
  ).toEqual([
    "--tools",
    "Read,ListMcpResourcesTool,ReadMcpResourceTool,ReadMcpResourceDirTool",
  ]);
  expect(command.args).toContain("mcp__evidence__read_evidence");
  expect(
    command.args.slice(
      command.args.indexOf("--resume"),
      command.args.indexOf("--resume") + 2,
    ),
  ).toEqual(["--resume", "session"]);
  expect(command.args).not.toContain("--no-session-persistence");
});
it("keeps native MCP result reading restricted without granting outside file access", () => {
  const command = buildHarnessCommand({
    agent,
    cwd: "/isolated",
    prompt: "question",
    mcp: [],
    role: "target",
    timeoutMs: 30_000,
  });
  expect(command.args[command.args.indexOf("--tools") + 1]?.split(",")).toEqual(
    [
      "Read",
      "ListMcpResourcesTool",
      "ReadMcpResourceTool",
      "ReadMcpResourceDirTool",
    ],
  );
  expect(command.args).toContain("--restricted");
  expect(command.args[command.args.indexOf("--permission-mode") + 1]).toBe(
    "dontAsk",
  );
  expect(command.args[command.args.indexOf("--allowedTools") + 1]).toBe(
    "mcp__answer__submit_answer",
  );
  expect(command.args).not.toContain("--add-dir");
  const judge = buildHarnessCommand({
    agent,
    cwd: "/isolated",
    prompt: "question",
    mcp: [],
    role: "judge",
    timeoutMs: 30_000,
  });
  expect(judge.args[judge.args.indexOf("--tools") + 1]).toBe("");
});
it("normalizes Claude content, errors, and cumulative usage", () => {
  expect(
    normalizeEvent("claude", {
      type: "assistant",
      message: { content: [{ type: "text", text: "Hello" }] },
    }),
  ).toMatchObject({ type: "message", message: "Hello" });
  expect(
    normalizeEvent("claude", {
      type: "result",
      is_error: true,
      errors: ["Capacity exhausted"],
    }),
  ).toMatchObject({ type: "error", message: "Capacity exhausted" });
  const event = normalizeEvent("claude", {
    type: "result",
    is_error: false,
    usage: {
      input_tokens: 10,
      cache_read_input_tokens: 20,
      cache_creation_input_tokens: 5,
      output_tokens: 3,
    },
    total_cost_usd: 0.1,
  });
  expect(normalizeHarnessUsage("claude", event?.data)).toEqual({
    inputTokens: 35,
    outputTokens: 3,
    cachedInputTokens: 20,
    costUsd: 0.1,
  });
});
it("runs Claude Code on Amazon Bedrock with the saved bearer key, region, and gateway endpoint", () => {
  const command = buildHarnessCommand({
    agent: { ...agent, model: "us.anthropic.claude-sonnet-4-5-20250929-v1:0" },
    cwd: "/isolated",
    prompt: "question",
    mcp: [],
    role: "target",
    timeoutMs: 30_000,
    env: {
      AWS_BEARER_TOKEN_BEDROCK: "fixture-bedrock-key",
      AMAZON_BEDROCK_BASE_URL: "https://gateway.example.com/bedrock",
      AWS_REGION: "us-west-2",
    },
  });
  expect(command.env).toMatchObject({
    CLAUDE_CODE_USE_BEDROCK: "1",
    ANTHROPIC_BEDROCK_BASE_URL: "https://gateway.example.com/bedrock",
    AWS_REGION: "us-west-2",
    AWS_BEARER_TOKEN_BEDROCK: "fixture-bedrock-key",
  });
  expect(command.env).not.toHaveProperty("AMAZON_BEDROCK_BASE_URL");
  expect(command.env).not.toHaveProperty("CLAUDE_CODE_SKIP_BEDROCK_AUTH");
  expect(
    command.args.slice(
      command.args.indexOf("--model"),
      command.args.indexOf("--model") + 2,
    ),
  ).toEqual(["--model", "us.anthropic.claude-sonnet-4-5-20250929-v1:0"]);
});
it("uses the default Bedrock endpoint for the region when the connection has no gateway URL", () => {
  const command = buildHarnessCommand({
    agent,
    cwd: "/isolated",
    prompt: "question",
    mcp: [],
    role: "target",
    timeoutMs: 30_000,
    env: {
      AWS_BEARER_TOKEN_BEDROCK: "fixture-bedrock-key",
      AWS_REGION: "eu-west-1",
    },
  });
  expect(command.env).toMatchObject({
    CLAUDE_CODE_USE_BEDROCK: "1",
    AWS_REGION: "eu-west-1",
  });
  expect(command.env).not.toHaveProperty("ANTHROPIC_BEDROCK_BASE_URL");
});
it("keeps Anthropic connections and local sign-in off the Bedrock path", () => {
  const environments: Array<Record<string, string>> = [
    { ANTHROPIC_AUTH_TOKEN: "fixture-token" },
    {},
  ];
  for (const env of environments) {
    const command = buildHarnessCommand({
      agent,
      cwd: "/isolated",
      prompt: "question",
      mcp: [],
      role: "target",
      timeoutMs: 30_000,
      env,
    });
    expect(command.env).not.toHaveProperty("CLAUDE_CODE_USE_BEDROCK");
  }
});
it("applies the agent's Claude Code environment settings to the process", () => {
  const command = buildHarnessCommand({
    agent: {
      ...agent,
      settings: {
        maxTurns: 8,
        environment: {
          ENABLE_TOOL_SEARCH: "false",
          DISABLE_PROMPT_CACHING: "1",
        },
      },
    },
    cwd: "/isolated",
    prompt: "question",
    mcp: [],
    role: "target",
    timeoutMs: 30_000,
    env: {
      AWS_BEARER_TOKEN_BEDROCK: "fixture-bedrock-key",
      AWS_REGION: "us-west-2",
    },
  });
  expect(command.env).toMatchObject({
    ENABLE_TOOL_SEARCH: "false",
    DISABLE_PROMPT_CACHING: "1",
    CLAUDE_CODE_USE_BEDROCK: "1",
  });
  expect(command.args.join(" ")).not.toContain("ENABLE_TOOL_SEARCH");
});

it.each(["true", "auto", "auto:0", "auto:100"])(
  "makes tool search available when explicitly requested with %s",
  (value) => {
    const command = buildHarnessCommand({
      agent: {
        ...agent,
        settings: { environment: { ENABLE_TOOL_SEARCH: value } },
      },
      cwd: "/isolated",
      prompt: "question",
      mcp: [],
      role: "target",
      timeoutMs: 30_000,
    });
    expect(
      command.args[command.args.indexOf("--tools") + 1]?.split(","),
    ).toContain("ToolSearch");
    expect(command.args).toContain("--restricted");
    expect(command.args[command.args.indexOf("--allowedTools") + 1]).toBe(
      "mcp__answer__submit_answer",
    );
  },
);
it("keeps tool search disabled when the effective environment disables it", () => {
  const command = buildHarnessCommand({
    agent: {
      ...agent,
      settings: { environment: { ENABLE_TOOL_SEARCH: "true" } },
    },
    cwd: "/isolated",
    prompt: "question",
    mcp: [],
    role: "target",
    timeoutMs: 30_000,
    env: { ENABLE_TOOL_SEARCH: "false" },
  });
  expect(command.env?.ENABLE_TOOL_SEARCH).toBe("false");
  expect(
    command.args[command.args.indexOf("--tools") + 1]?.split(","),
  ).not.toContain("ToolSearch");
});
it("honors the beta-disable policy over an explicit tool search request", () => {
  const command = buildHarnessCommand({
    agent: {
      ...agent,
      settings: {
        environment: {
          ENABLE_TOOL_SEARCH: "true",
          CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: "1",
        },
      },
    },
    cwd: "/isolated",
    prompt: "question",
    mcp: [],
    role: "target",
    timeoutMs: 30_000,
  });
  expect(
    command.args[command.args.indexOf("--tools") + 1]?.split(","),
  ).not.toContain("ToolSearch");
});

it("grants all tools only on the materialized wildcard server", () => {
  const command = buildHarnessCommand({
    agent,
    cwd: "/isolated",
    prompt: "question",
    mcp: [
      { ...tableau, tools: [] },
      { ...tableau, name: "tableau1" },
    ],
    role: "target",
    timeoutMs: 30_000,
  });
  expect(flag(command.args, "--allowedTools")?.split(",")).toEqual([
    "mcp__tableau__*",
    "mcp__tableau1__query-datasource",
    "mcp__answer__submit_answer",
  ]);
});

it("rejects distinct selected tools with the same Claude action name", () => {
  expect(() =>
    buildHarnessCommand({
      agent,
      cwd: "/isolated",
      prompt: "question",
      mcp: [{ ...tableau, tools: ["query.data", "query_data"] }],
      role: "target",
      timeoutMs: 30_000,
    }),
  ).toThrow(/same Claude tool name/);
});

it("keeps Claude retry events and malformed API statuses out of failure classification", () => {
  expect(
    normalizeEvent("claude", {
      type: "system",
      subtype: "api_retry",
      error_status: 429,
    }),
  ).toMatchObject({ type: "provider.event" });
  for (const status of ["401", 403.2, 200, 600])
    expect(
      normalizeEvent("claude", {
        type: "result",
        is_error: true,
        terminal_reason: "api_error",
        api_error_status: status,
      })?.data ?? {},
    ).not.toHaveProperty("statusCode");
});

it("joins adjacent Claude text blocks without altering their content", () => {
  expect(
    normalizeEvent("claude", {
      type: "assistant",
      message: {
        id: "a",
        content: [
          { type: "text", text: '{"message":"fir' },
          { type: "text", text: 'st"}' },
        ],
      },
    })?.message,
  ).toBe('{"message":"first"}');
});
