import { expect, it } from "vitest";
import { buildHarnessCommand, normalizeEvent } from "./harness.js";
import {
  openCodeConversationExists,
  openCodeToolOutputTruncated,
} from "./opencode.js";
import type { ProcessSpec } from "./process-supervisor.js";

const input = {
  agent: {
    harness: "opencode",
    model: "anthropic/claude-sonnet-4-5",
    systemPrompt: "Configured system instructions",
    tools: ["lookup"],
    connections: [],
    settings: { maxTurns: 12, reasoningEffort: "high" },
  },
  cwd: "/isolated",
  prompt: "Public question",
  mcp: [
    {
      name: "fixture",
      command: "fixture-command",
      args: [],
      env: {},
      tools: ["lookup"],
    },
  ],
  role: "target" as const,
  timeoutMs: 900_000,
};

it("uses the supported OpenCode V2 CLI and preserves the selected model variant", () => {
  const command = buildHarnessCommand(input);
  expect(command.args).toContain("--standalone");
  expect(command.args).not.toContain("--pure");
  expect(command.args).not.toContain("--dir");
  expect(command.args).not.toContain("--variant");
  expect(command.args).toContain("anthropic/claude-sonnet-4-5#high");
  expect(command.cwd).toBe(input.cwd);
});

it("preserves native MCP schema exposure and server instructions behind the tool allowlist", () => {
  const command = buildHarnessCommand(input);
  const config = JSON.parse(command.env!.OPENCODE_CONFIG_CONTENT!);
  expect(config.mcp.servers.fixture).toMatchObject({
    type: "local",
    codemode: false,
    timeout: { startup: 120_000, catalog: 120_000, execution: 900_000 },
  });
  expect(config.agents.evaluation).toMatchObject({
    mode: "primary",
    steps: 13,
    permissions: [
      { action: "*", resource: "*", effect: "deny" },
      { action: "fixture_*", resource: "*", effect: "allow" },
      { action: "answer_*", resource: "*", effect: "allow" },
      {
        action: "opencode_list_mcp_resources",
        resource: "fixture",
        effect: "allow",
      },
      {
        action: "opencode_read_mcp_resource",
        resource: "fixture:*",
        effect: "allow",
      },
      {
        action: "opencode_list_mcp_resources",
        resource: "answer",
        effect: "allow",
      },
      {
        action: "opencode_read_mcp_resource",
        resource: "answer:*",
        effect: "allow",
      },
    ],
  });
  expect(command.env!.OPENCODE_DISABLE_PROJECT_CONFIG).toBe("true");
  expect(config.tool_output).toEqual({
    max_bytes: 4_000_000,
    max_lines: 4_000_000,
  });
});

it.each([
  ["target", 2],
  ["researcher", 2],
  ["judge", 1],
] as const)(
  "reserves a text-only final step when %s has tools",
  (role, steps) => {
    const command = buildHarnessCommand({
      ...input,
      role,
      agent: { ...input.agent, tools: [], settings: { maxTurns: 1 } },
      mcp: [],
    });
    expect(
      JSON.parse(command.env!.OPENCODE_CONFIG_CONTENT!).agents.evaluation.steps,
    ).toBe(steps);
  },
);

it("uses the configured invocation output budget rather than a lower native tool-output limit", () => {
  const command = buildHarnessCommand({ ...input, maxOutputBytes: 16_000_000 });
  const config = JSON.parse(command.env!.OPENCODE_CONFIG_CONTENT!);
  expect(config.tool_output).toEqual({
    max_bytes: 16_000_000,
    max_lines: 16_000_000,
  });
});

it.each([
  ["anthropic/claude-sonnet-4-5", { temperature: 0.2, max_tokens: 37 }],
  ["openai/gpt-6-luna", { temperature: 0.2, max_output_tokens: 37 }],
  ["openrouter/provider/model", { temperature: 0.2, max_tokens: 37 }],
  [
    "amazon-bedrock/model",
    { inferenceConfig: { temperature: 0.2, maxTokens: 37 } },
  ],
])("applies configured request settings for %s", (model, body) => {
  const command = buildHarnessCommand({
    ...input,
    agent: {
      ...input.agent,
      model,
      settings: { maxTurns: 12, temperature: 0.2, maxOutputTokens: 37 },
    },
  });
  const config = JSON.parse(command.env!.OPENCODE_CONFIG_CONTENT!);
  expect(config.providers[model.split("/")[0]!].body).toEqual(body);
  expect(config.agents.evaluation.request).toBeUndefined();
});

it("rejects unsupported provider request settings instead of silently dropping them", () => {
  expect(() =>
    buildHarnessCommand({
      ...input,
      agent: {
        ...input.agent,
        model: "unknown/model",
        settings: { maxTurns: 12, maxOutputTokens: 37 },
      },
    }),
  ).toThrow("request settings are not supported");
});

it("preserves the provider HTTP status reported by OpenCode V2", () => {
  const event = normalizeEvent("opencode", {
    type: "error",
    sessionID: "session",
    error: {
      type: "provider.auth",
      message: "Local fixture rejection",
      status: 403,
    },
  });
  expect(event).toMatchObject({
    type: "error",
    message: "Local fixture rejection",
    data: { statusCode: 403 },
  });
  expect(
    normalizeEvent("codex", {
      type: "error",
      error: { message: "Other error", status: 403 },
    })?.data,
  ).toBeUndefined();
});

it("recognizes native tool-output truncation without interpreting server content as a limit signal", () => {
  const raw = {
    type: "tool_use",
    part: {
      type: "tool",
      state: {
        status: "completed",
        metadata: { metadata: { truncated: true } },
      },
    },
  };
  expect(openCodeToolOutputTruncated(raw)).toBe(true);
  expect(
    openCodeToolOutputTruncated({
      ...raw,
      part: {
        type: "tool",
        state: { status: "completed", output: '{"truncated":true}' },
      },
    }),
  ).toBe(false);
  expect(openCodeToolOutputTruncated({ ...raw, type: "text" })).toBe(false);
});

it.each([
  [0, '{"data":{"id":"saved-session"}}', true],
  [1, '{"_tag":"SessionNotFoundError"}', false],
  [0, '{"data":{"id":"different-session"}}', false],
  [0, "invalid", false],
])(
  "checks existing OpenCode conversation metadata before a resume: %s %s",
  async (exitCode, stdout, expected) => {
    const command = buildHarnessCommand({
      ...input,
      conversationId: "saved-session",
    });
    let checked: ProcessSpec | undefined;
    const supervisor = {
      async run(specification: ProcessSpec) {
        checked = specification;
        return {
          exitCode,
          stdout,
          stderr: "",
          interrupted: false,
          timedOut: false,
          outputLimited: false,
          durationMs: 1,
        };
      },
    };
    expect(
      await openCodeConversationExists({
        supervisor,
        command,
        conversationId: "saved-session",
        signal: new AbortController().signal,
        timeoutMs: 900_000,
      }),
    ).toBe(expected);
    expect(checked?.args).toEqual([
      "--standalone",
      "api",
      "session.get",
      "--param",
      "sessionID=saved-session",
    ]);
    expect(checked?.timeoutMs).toBe(15_000);
    expect(checked?.env?.OPENCODE_DISABLE_MODELS_FETCH).toBe("true");
    expect(JSON.parse(checked!.env!.OPENCODE_CONFIG_CONTENT!).mcp).toEqual({
      servers: {},
    });
    expect(
      JSON.parse(command.env!.OPENCODE_CONFIG_CONTENT!).mcp.servers,
    ).toHaveProperty("fixture");
  },
);

it("preserves cleanup failures while checking OpenCode conversation continuity", async () => {
  const failure = Object.assign(new Error("Cleanup failed"), {
    code: "cleanup_failed",
  });
  await expect(
    openCodeConversationExists({
      supervisor: {
        run: async () => {
          throw failure;
        },
      },
      command: buildHarnessCommand(input),
      conversationId: "saved-session",
      signal: new AbortController().signal,
      timeoutMs: 900_000,
    }),
  ).rejects.toBe(failure);
});
