import { afterEach, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { createRuntime } from "./index.js";
import type { AgentConfig } from "../contracts.js";

vi.mock("./platform.js", () => ({
  createPlatformServices: () => {
    const secrets = new Map<string, string>();
    return {
      initialize: async () => undefined,
      supervisor: {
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
  return { runtime, bedrock, anthropic, openai };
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
