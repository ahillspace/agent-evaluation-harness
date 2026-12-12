import { expect, it } from "vitest";
import {
  buildHarnessCommand,
  normalizeEvent,
  reserveNativeTools,
  redact,
  buildTargetPrompt,
} from "./harness.js";
import type { AgentConfig } from "../contracts.js";

const agent: AgentConfig = {
  harness: "codex",
  model: "catalog/model",
  systemPrompt: "Configured system prompt",
  tools: [],
  connections: [],
  settings: { maxTurns: 20 },
};
it("isolates target tools and places the configured system prompt in the system configuration", () => {
  const command = buildHarnessCommand({
    agent,
    codexCatalogPath: "C:/isolated/catalog.json",
    cwd: "C:/isolated",
    prompt: "public question",
    mcp: [],
    role: "target",
    timeoutMs: 30_000,
  });
  expect(command.args).toContain("--ignore-user-config");
  expect(command.args).toContain("--ignore-rules");
  expect(command.args).toContain("shell_tool");
  expect(command.args).toContain("multi_agent");
  expect(command.args).toContain("--strict-config");
  expect(
    command.args.some((argument) =>
      argument.startsWith("model_instructions_file="),
    ),
  ).toBe(true);
  expect(command.args).not.toContain(
    "--dangerously-bypass-approvals-and-sandbox",
  );
});
it("shows exactly the public answer schema in the target prompt and forwards its file only to the target bridge", () => {
  const format = {
    type: "table" as const,
    columns: [
      { name: "billing_country", type: "string" as const, nullable: false },
      { name: "COUNT(*)", type: "integer" as const, nullable: false },
    ],
  };
  const prompt = buildTargetPrompt(agent, {
    id: "q",
    text: "Count invoices by country.",
    tags: [],
    answerFormat: format,
  });
  expect(prompt).toContain("billing_country");
  expect(prompt).toContain("COUNT(*)");
  expect(prompt).toContain("additionalProperties");
  const target = buildHarnessCommand({
    agent,
    codexCatalogPath: "C:/isolated/catalog.json",
    cwd: "C:/isolated",
    prompt,
    mcp: [],
    role: "target",
    timeoutMs: 30_000,
    answerFormatPath: "C:/isolated/answer-format.json",
  });
  expect(target.args.join(" ")).toContain("answer-format.json");
  const judge = buildHarnessCommand({
    agent,
    codexCatalogPath: "C:/isolated/catalog.json",
    cwd: "C:/isolated",
    prompt: "Judge",
    mcp: [],
    role: "judge",
    timeoutMs: 30_000,
    answerFormatPath: "C:/isolated/answer-format.json",
  });
  expect(judge.args.join(" ")).not.toContain("answer-format.json");
  expect(
    buildTargetPrompt(agent, { id: "old", text: "Question", tags: [] }),
  ).not.toContain("billing_country");
});
it("OpenCode denies default tools and enables only configured MCP bindings", () => {
  const command = buildHarnessCommand({
    agent: { ...agent, harness: "opencode" },
    cwd: "C:/isolated",
    prompt: "public question",
    mcp: [],
    role: "judge",
    timeoutMs: 30_000,
  });
  const config = JSON.parse(command.env!.OPENCODE_CONFIG_CONTENT!);
  expect(config.agents.evaluation.permissions).toEqual([
    { action: "*", resource: "*", effect: "deny" },
  ]);
  expect(config.mcp.servers).toEqual({});
  expect(config.experimental.subagent_depth).toBe(0);
});
it("lets Codex MCP calls use the invocation deadline instead of a shorter native default", () => {
  const command = buildHarnessCommand({
    agent,
    codexCatalogPath: "C:/isolated/catalog.json",
    cwd: "C:/isolated",
    prompt: "public question",
    mcp: [
      {
        name: "tableau",
        command: "fixture",
        args: [],
        env: {},
        tools: ["query-datasource"],
      },
    ],
    role: "target",
    timeoutMs: 900_000,
  });
  expect(command.args).toContain("mcp_servers.tableau.tool_timeout_sec=900");
  expect(command.args).toContain("mcp_servers.answer.tool_timeout_sec=900");
  expect(command.args).toContain("mcp_servers.tableau.startup_timeout_sec=120");
});
it("exposes selected MCP argument schemas without requiring deferred tool search", () => {
  const command = buildHarnessCommand({
    agent,
    codexCatalogPath: "C:/isolated/catalog.json",
    cwd: "C:/isolated",
    prompt: "public question",
    mcp: [
      {
        name: "tableau",
        command: "fixture",
        args: [],
        env: {},
        tools: ["query-datasource"],
      },
    ],
    role: "target",
    timeoutMs: 30_000,
  });
  expect(command.args).toContain(
    'mcp_servers.tableau.omit_tools_from=["deferred"]',
  );
  expect(command.args).toContain(
    'mcp_servers.answer.omit_tools_from=["deferred"]',
  );
  expect(command.args).toContain(
    'mcp_servers.tableau.enabled_tools=["query-datasource"]',
  );
  expect(command.args).toContain(
    'features.code_mode.direct_only_tool_namespaces=["mcp__tableau"]',
  );
  expect(command.args).toContain(
    "mcp_servers.tableau.tool_input_schema_max_bytes=1048576",
  );
});
it("disables Code Mode for every Codex role while retaining native MCP schema and tool boundaries", () => {
  for (const role of ["target", "researcher", "judge"] as const) {
    const command = buildHarnessCommand({
      agent: { ...agent, settings: { codeMode: false } },
      cwd: "C:/isolated",
      prompt: "public question",
      mcp: [
        {
          name: "tableau",
          command: "fixture",
          args: [],
          env: {},
          tools: ["query-datasource"],
        },
      ],
      role,
      timeoutMs: 900_000,
      codexCatalogPath: "C:/isolated/native-model-catalog.json",
    });
    const modeIndex = command.args.indexOf("code_mode_host");
    expect(command.args[modeIndex - 1]).toBe("--disable");
    expect(command.args).toContain("features.code_mode.enabled=false");
    expect(
      command.args.some((arg) =>
        arg.startsWith("features.code_mode.direct_only_tool_namespaces"),
      ),
    ).toBe(false);
    expect(command.args).toContain(
      'model_catalog_json="C:/isolated/native-model-catalog.json"',
    );
    expect(command.args).toContain(
      'mcp_servers.tableau.omit_tools_from=["deferred"]',
    );
    expect(command.args).toContain(
      "mcp_servers.tableau.tool_input_schema_max_bytes=1048576",
    );
    expect(command.args).toContain("mcp_servers.tableau.tool_timeout_sec=900");
    expect(command.args).toContain(
      'mcp_servers.tableau.enabled_tools=["query-datasource"]',
    );
  }
});
it("gives native Codex targets a direct answer protocol while preserving the existing Code Mode default", () => {
  const question = {
    id: "q",
    text: "Count invoices.",
    tags: [],
    answerFormat: {
      type: "scalar" as const,
      valueType: "integer" as const,
      nullable: false,
    },
  };
  const native = buildTargetPrompt(
    { ...agent, settings: { codeMode: false } },
    question,
  );
  expect(native).not.toContain("functions.exec");
  expect(native).not.toContain("await tools.");
  expect(native).toContain("mcp__answer.submit_answer");
  expect(native).toContain('"type":"integer"');
  expect(buildTargetPrompt(agent, question)).toContain("Use functions.exec");
});
it("normalizes tool evidence without discarding tool names or outputs", () => {
  const event = normalizeEvent("codex", {
    type: "item.completed",
    item: {
      type: "mcp_tool_call",
      server: "tableau",
      tool: "query",
      arguments: { x: 1 },
      result: { data: 42 },
    },
  });
  expect(event?.type).toBe("tool.completed");
  expect(event?.message).toContain("query");
  expect(event?.data).toMatchObject({ result: { data: 42 } });
});
it("redacts raw and JSON escaped credentials", () => {
  const secret = 's"ecret';
  expect(redact(JSON.stringify({ value: secret }), [secret])).not.toContain(
    "ecret",
  );
});
it("selects explicit API credentials without putting their values in command arguments", () => {
  const command = buildHarnessCommand({
    agent,
    codexCatalogPath: "C:/isolated/catalog.json",
    cwd: "C:/isolated",
    prompt: "question",
    mcp: [],
    role: "target",
    env: {
      OPENAI_API_KEY: "sensitive-key",
      OPENAI_BASE_URL: "https://example.com/v1",
    },
    timeoutMs: 30_000,
  });
  expect(command.args).toContain('model_provider="aeh_openai"');
  expect(command.args.join(" ")).not.toContain("sensitive-key");
  expect(command.env?.OPENAI_API_KEY).toBe("sensitive-key");
});
it("classifies Codex capacity only from trusted provider error envelopes", () => {
  for (const raw of [
    {
      type: "error",
      message: "Selected model is at capacity. Please try a different model.",
    },
    {
      type: "turn.failed",
      error: { message: "Unavailable", code: "model_busy" },
    },
  ])
    expect(normalizeEvent("codex", raw)?.data).toMatchObject({
      providerCode: "model_capacity",
    });
  expect(
    normalizeEvent("codex", {
      type: "item.completed",
      item: {
        type: "agent_message",
        text: "Selected model is at capacity. Please try a different model.",
      },
    })?.type,
  ).toBe("message");
  expect(
    normalizeEvent("codex", {
      type: "item.completed",
      item: {
        type: "error",
        message: "Selected model is at capacity. Please try a different model.",
      },
    })?.data,
  ).toBeUndefined();
});

it("charges native calls once and leaves bridge calls for the MCP helper", () => {
  const codex = (type: string, server: string) =>
    normalizeEvent("codex", {
      type,
      item: { type: "mcp_tool_call", server, tool: "lookup" },
    });
  const openCode = (tool: string) =>
    normalizeEvent("opencode", {
      type: "tool_use",
      part: { type: "tool", tool },
    });
  const claude = normalizeEvent("claude", {
    type: "assistant",
    message: {
      content: ["ToolSearch", "Read", "mcp__tableau__query"].map((name) => ({
        type: "tool_use",
        name,
      })),
    },
  });
  let calls = 0;
  const reserve = () => ++calls <= 4;
  expect(reserveNativeTools("claude", claude, reserve)).toBe(true);
  expect(calls).toBe(2);
  for (const event of [
    codex("item.started", "codex"),
    codex("item.completed", "codex"),
    codex("item.started", "answer"),
  ])
    expect(reserveNativeTools("codex", event, reserve)).toBe(true);
  expect(calls).toBe(3);
  expect(
    reserveNativeTools("opencode", openCode("answer_submit_answer"), reserve),
  ).toBe(true);
  expect(
    reserveNativeTools(
      "opencode",
      openCode("opencode_read_mcp_resource"),
      reserve,
    ),
  ).toBe(true);
  expect(
    reserveNativeTools(
      "opencode",
      openCode("opencode_list_mcp_resources"),
      reserve,
    ),
  ).toBe(false);
});
