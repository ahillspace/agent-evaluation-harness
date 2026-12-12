import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import {
  fixtureAgent,
  fixtureRuntime,
} from "../../tests/fixtures/application.js";
import type { AgentConfig, ResearchInput } from "../contracts.js";
import { validateModelSettings } from "../contracts/model-settings.js";
import { buildHarnessCommand } from "../runtime/harness.js";
import { createApplication } from "./application.js";

const bedrock = { ...fixtureAgent, harness: "bedrock" };
const explicitDefault = { ...bedrock, settings: { maxOutputTokens: 4096 } };
const openCode = {
  ...fixtureAgent,
  harness: "opencode",
  model: "openai/model#high",
};
const tableau = {
  connectionId: "tableau",
  provider: "tableau",
  settings: {},
  credentialFields: [],
};
const query = { ...fixtureAgent, connections: [tableau], tools: ["query"] };

async function research(
  baseline: AgentConfig,
  proposal: AgentConfig,
  options: Partial<
    Pick<ResearchInput, "allowedChanges" | "searchSpace" | "researcher">
  > = {},
) {
  const directory = await mkdtemp(join(tmpdir(), "research-provider-"));
  const runtime = fixtureRuntime({
    async resolveAgent(agent) {
      if (agent.connections.some((binding) => binding.connectionId === "gone"))
        throw new Error("Connection does not exist.");
      return {
        ...agent,
        settings: { maxTurns: 40, authSource: "local", ...agent.settings },
      };
    },
    async researcher({ conversationId }) {
      return conversationId
        ? { conversationId, message: "Done", control: "stop" }
        : {
            conversationId: "session",
            message: "Try",
            control: "continue",
            proposal,
          };
    },
  });
  const app = await createApplication({ dataDirectory: directory, runtime });
  onTestFinished(async () => {
    await app.close();
    await rm(directory, { recursive: true, force: true });
  });
  const bank = await app.execute("banks.create", {
    name: "Example",
    questions: [{ id: "q", text: "Count?", expected: 42 }],
  });
  const { session } = await app.execute("research.launch", {
    baseline: { bankRevisionId: bank.id, agent: baseline },
    researcher: fixtureAgent,
    objective: "Improve",
    maxCandidates: 1,
    ...options,
  });
  await app.waitForIdle();
  return (await app.execute("research.get", { sessionId: session.id })).session;
}

it("ignores target tools before resolving a researcher but keeps its model binding", async () => {
  const model = { ...tableau, provider: "openai", connectionId: "model" };
  const session = await research(fixtureAgent, fixtureAgent, {
    researcher: {
      ...query,
      connections: [{ ...tableau, connectionId: "gone" }, model],
    },
  });
  expect(session.configuration.researcher).toMatchObject({
    tools: [],
    connections: [model],
  });
});

it("compares effective defaults for both prompt-only and bounded setting changes", async () => {
  const prompt = { ...fixtureAgent, systemPrompt: "Changed" };
  const options = { searchSpace: { settings: { maxTurns: [41] } } };
  const allowed = await research(fixtureAgent, prompt, {
    ...options,
    allowedChanges: ["systemPrompt"],
  });
  expect(allowed.runIds).toHaveLength(2);
  const changed = { ...prompt, settings: { maxTurns: 41 } };
  expect((await research(fixtureAgent, changed, options)).runIds).toHaveLength(
    2,
  );
  expect(
    (
      await research(fixtureAgent, changed, {
        allowedChanges: ["systemPrompt"],
      })
    ).error,
  ).toMatch(/changed settings/);
});

it.each<[string, AgentConfig, AgentConfig, number]>([
  ["Bedrock explicit default", bedrock, explicitDefault, 1],
  ["Bedrock omitted default", explicitDefault, bedrock, 1],
  [
    "Bedrock non-default",
    bedrock,
    { ...bedrock, settings: { maxOutputTokens: 4097 } },
    2,
  ],
  [
    "default Code Mode",
    fixtureAgent,
    { ...fixtureAgent, settings: { codeMode: true } },
    1,
  ],
  [
    "native mode",
    fixtureAgent,
    { ...fixtureAgent, settings: { codeMode: false } },
    2,
  ],
  [
    "redundant effort",
    openCode,
    { ...openCode, settings: { reasoningEffort: "high" } },
    1,
  ],
  ["mixed selection", query, { ...query, tools: ["query", "*"] }, 1],
  [
    "named tool order",
    { ...query, tools: ["query", "list"] },
    { ...query, tools: ["list", "query"] },
    1,
  ],
  ["repeated named tool", query, { ...query, tools: ["query", "query"] }, 1],
  ["additional named tool", query, { ...query, tools: ["list", "query"] }, 2],
  ["wildcard alone", query, { ...query, tools: ["*"] }, 2],
  [
    "no tools versus all",
    { ...query, tools: [] },
    { ...query, tools: ["tableau.*"] },
    2,
  ],
])(
  "charges only distinct providers and tool selections (%s)",
  async (_, baseline, proposal, calls) => {
    const session = await research(baseline, proposal);
    expect(session.status).toBe("completed");
    expect(session.runIds).toHaveLength(calls);
  },
);

it("rejects conflicting OpenCode variants and admits a genuinely selected variant", async () => {
  const low = "openai/model#low";
  const settings = { reasoningEffort: "high" };
  expect(() => validateModelSettings("opencode", settings, low)).toThrow(
    /reasoningEffort/,
  );
  const options = {
    allowedChanges: ["model"] as ResearchInput["allowedChanges"],
    searchSpace: { models: [low] },
  };
  const baseline = { ...openCode, settings };
  const conflict = await research(
    baseline,
    { ...baseline, model: low },
    options,
  );
  expect(conflict.error).toMatch(/reasoningEffort/);
  expect(conflict.runIds).toHaveLength(1);
  const valid = await research(openCode, { ...openCode, model: low }, options);
  expect(valid.runIds).toHaveLength(2);
});

it.each([
  ["openai/first", "openai/second#high"],
  ["openai/first#high", "openai/second"],
])(
  "permits changing %s to %s with unchanged OpenCode effort",
  async (from, to) => {
    const settings = { reasoningEffort: "high" };
    const session = await research(
      { ...openCode, model: from, settings },
      { ...openCode, model: to, settings },
      {
        allowedChanges: ["model"],
        searchSpace: { models: [to], settings: {} },
      },
    );
    expect(session.status).toBe("completed");
    expect(session.runIds).toHaveLength(2);
  },
);

it("checks a changed OpenCode effort even when both models spell out their variants", async () => {
  const baseline = { ...openCode, settings: { reasoningEffort: "high" } };
  const candidate = {
    ...openCode,
    model: "openai/second#low",
    settings: { reasoningEffort: "low" },
  };
  const restricted = await research(baseline, candidate, {
    allowedChanges: ["model"],
  });
  expect(restricted.error).toMatch(/changed settings/);
  const bounded = await research(baseline, candidate, {
    allowedChanges: ["model", "settings"],
    searchSpace: { settings: { reasoningEffort: ["medium"] } },
  });
  expect(bounded.error).toMatch(/reasoningEffort setting/);
});

it("allows a changed prompt with a redundant OpenCode effort and checks the effective model limit", async () => {
  const proposal = {
    ...openCode,
    systemPrompt: "Changed",
    settings: { reasoningEffort: "high" },
  };
  const allowed = await research(openCode, proposal, {
    allowedChanges: ["systemPrompt"],
    searchSpace: { settings: {}, models: [openCode.model] },
  });
  expect(allowed.runIds).toHaveLength(2);
  const plain = { ...openCode, model: "openai/model" };
  const denied = await research(
    plain,
    { ...proposal, model: plain.model },
    {
      searchSpace: { models: ["openai/model#low"] },
    },
  );
  expect(denied.error).toMatch(/model is outside/);
});

it("continues using the historical effort for already frozen OpenCode records", () => {
  const agent = { ...openCode, settings: { reasoningEffort: "low" } };
  const command = buildHarnessCommand({
    agent,
    role: "target",
    cwd: tmpdir(),
    prompt: "Count?",
    mcp: [],
    timeoutMs: 1000,
  });
  expect(command.args[command.args.indexOf("--model") + 1]).toBe(
    "openai/model#low",
  );
  expect(agent.model).toBe(openCode.model);
});
