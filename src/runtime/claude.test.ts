import { expect, it } from "vitest";
import { buildHarnessCommand, normalizeEvent } from "./harness.js";
import { normalizeHarnessUsage } from "./usage.js";
const agent = {
  harness: "claude",
  model: "sonnet",
  systemPrompt: "Only configured instructions",
  settings: { maxTurns: 8 },
  tools: [],
  connections: [],
};
it("isolates Claude builtins and resumes the exact researcher conversation", () => {
  const command = buildHarnessCommand({
    agent,
    cwd: "/isolated",
    prompt: "question",
    mcp: [],
    role: "researcher",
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
  ).toEqual(["--tools", ""]);
  expect(command.args).toContain("mcp__evidence__read_evidence");
  expect(
    command.args.slice(
      command.args.indexOf("--resume"),
      command.args.indexOf("--resume") + 2,
    ),
  ).toEqual(["--resume", "session"]);
  expect(command.args).not.toContain("--no-session-persistence");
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
