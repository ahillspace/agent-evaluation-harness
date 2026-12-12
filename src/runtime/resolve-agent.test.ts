import { supportedVersion } from "../../tests/fixtures/harness-version.js";
import { afterEach, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { createApplication } from "../application/application.js";
import {
  fixtureAgent,
  fixtureRuntime,
} from "../../tests/fixtures/application.js";
import { createRuntime } from "./index.js";
import type { AgentConfig } from "../contracts.js";

vi.mock("./platform.js", () => ({
  createPlatformServices: () => {
    const secrets = new Map<string, string>();
    return {
      initialize: async () => undefined,
      supervisor: {
        run: async () => supportedVersion,
        recover: async () => ({ recovered: 0 }),
        close: async () => undefined,
      },
      secrets: {
        allocate: async () => randomUUID(),
        owns: async (id: string) => secrets.has(id),
        read: async (id: string) => secrets.get(id),
        write: async (id: string, value: string) => {
          secrets.set(id, value);
        },
        delete: async (id: string) => {
          secrets.delete(id);
        },
      },
    };
  },
}));

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
async function fixture() {
  const directory = await mkdtemp(path.join(tmpdir(), "aeh-resolve-agent-"));
  const runtime = createRuntime({ stateDirectory: directory });
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  cleanups.push(() => runtime.close());
  const bedrock = await runtime.saveConnection({
    name: "Bedrock gateway",
    provider: "amazon-bedrock",
    settings: {
      region: "us-west-2",
      authMode: "bearer",
      baseUrl: "https://gateway.example.com/bedrock",
    },
    credentials: { apiKey: "fixture-bedrock-key" },
  });
  const anthropic = await runtime.saveConnection({
    name: "Anthropic",
    provider: "anthropic",
    settings: { authMode: "api-key" },
    credentials: { apiKey: "fixture-anthropic-key" },
  });
  const openai = await runtime.saveConnection({
    name: "OpenAI",
    provider: "openai",
    settings: { authMode: "api-key" },
    credentials: { apiKey: "fixture-openai-key" },
  });
  return { directory, runtime, bedrock, anthropic, openai };
}
const claude = (connections: AgentConfig["connections"]): AgentConfig => ({
  harness: "claude",
  model: "us.anthropic.claude-sonnet-4-5-20250929-v1:0",
  systemPrompt: "Answer.",
  settings: { maxTurns: 8, environment: { ENABLE_TOOL_SEARCH: "false" } },
  tools: [],
  connections,
});
const binding = (connection: { id: string; provider: string }) => ({
  connectionId: connection.id,
  provider: connection.provider,
  settings: {},
  credentialFields: [],
});

it("checkpoints connected saved-answer judgments with and without a resource ID", async () => {
  const { directory, runtime, bedrock } = await fixture();
  const judge = vi.fn(async () => ({ verdict: true }));
  const target = vi.fn(async () => ({ answer: 42, text: "42" }));
  const app = await createApplication({
    dataDirectory: directory,
    runtime: fixtureRuntime({
      execute: target,
      resolveAgent: runtime.resolveAgent.bind(runtime),
      judge,
    }),
  });
  cleanups.push(() => app.close());
  const bank = await app.execute("banks.create", {
    name: "Fixture",
    questions: [{ id: "q", text: "Count?", expected: 42 }],
  });
  const { run } = await app.execute("runs.launch", {
    bankRevisionId: bank.id,
    agent: fixtureAgent,
  });
  await app.waitForIdle();
  for (const resource of [{}, { resourceId: "fixture" }]) {
    const pass = await app.execute("runs.assess", {
      runId: run.id,
      name: "Saved answer",
      source: "llm",
      judge: {
        enabled: true,
        agent: {
          ...fixtureAgent,
          harness: "bedrock",
          connections: [{ ...binding(bedrock), ...resource }],
        },
      },
    });
    const saved = await app.execute("runs.export-assessment", {
      runId: run.id,
      passId: pass.id,
    });
    expect(saved.coverage.correct).toBe(1);
    expect(saved.judgments[0]?.request).toHaveProperty(
      "configuration.agent.connections.0",
      {
        connectionId: bedrock.id,
        provider: bedrock.provider,
        settings: bedrock.settings,
        credentialFields: ["apiKey"],
        ...resource,
      },
    );
  }
  expect(judge).toHaveBeenCalledTimes(2);
  expect(target).toHaveBeenCalledTimes(1);
});

it("freezes a Claude Code agent on a Bedrock connection with its environment settings", async () => {
  const { runtime, bedrock } = await fixture();
  const frozen = await runtime.resolveAgent(claude([binding(bedrock)]));
  expect(frozen.model).toBe("us.anthropic.claude-sonnet-4-5-20250929-v1:0");
  expect(frozen.settings).toEqual({
    maxTurns: 8,
    environment: { ENABLE_TOOL_SEARCH: "false" },
    authSource: "connection",
  });
  expect(frozen.connections).toEqual([
    {
      connectionId: bedrock.id,
      provider: "amazon-bedrock",
      settings: {
        region: "us-west-2",
        authMode: "bearer",
        baseUrl: "https://gateway.example.com/bedrock",
      },
      credentialFields: ["apiKey"],
    },
  ]);
  expect(JSON.stringify(frozen)).not.toContain("fixture-bedrock-key");
});
it("still freezes a Claude Code agent on an Anthropic connection", async () => {
  const { runtime, anthropic } = await fixture();
  const frozen = await runtime.resolveAgent(claude([binding(anthropic)]));
  expect(frozen.connections[0]?.provider).toBe("anthropic");
});
it("keeps Claude Code to at most one compatible model connection", async () => {
  const { runtime, bedrock, anthropic, openai } = await fixture();
  await expect(
    runtime.resolveAgent(claude([binding(bedrock), binding(anthropic)])),
  ).rejects.toThrow("at most one model credential connection");
  await expect(runtime.resolveAgent(claude([binding(openai)]))).rejects.toThrow(
    "at most one model credential connection",
  );
});
it("rejects Claude Code environment settings on other harnesses before launch", async () => {
  const { runtime, openai } = await fixture();
  await expect(
    runtime.resolveAgent({
      ...claude([binding(openai)]),
      harness: "codex",
      model: "gpt-test",
    }),
  ).rejects.toThrow("codex does not support environment settings");
});

it("rejects an escaped credential copied into the system prompt before freezing", async () => {
  const { runtime } = await fixture();
  const marker = 'fixture"key\\part';
  const saved = await runtime.saveConnection({
    name: "Example",
    provider: "anthropic",
    settings: {},
    credentials: { apiKey: marker },
  });
  await expect(
    runtime.resolveAgent({
      ...claude([binding(saved)]),
      systemPrompt: "Prompt including " + marker,
    }),
  ).rejects.toThrow(/credentials/i);
});
