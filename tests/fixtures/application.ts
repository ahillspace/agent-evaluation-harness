import type { AgentConfig, RuntimePort } from "../../src/contracts.js";
import { targetFixture } from "./runtime-targets.js";

export const fixtureAgent: AgentConfig = {
  harness: "codex",
  model: "test",
  systemPrompt: "Answer the question.",
  settings: {},
  tools: [],
  connections: [],
};
export function fixtureRuntime(
  overrides: Partial<RuntimePort> = {},
): RuntimePort {
  return {
    ...targetFixture,
    resolveAgent: async (value) => value,
    discover: async () => ({
      harnesses: [],
      connectionProviders: [],
      maxConcurrency: 1,
    }),
    recover: async () => ({ recovered: [], errors: [] }),
    close: async () => {},
    listConnections: async () => [],
    saveConnection: async () => {
      throw new Error("Unused");
    },
    deleteConnection: async () => {},
    testConnection: async () => ({ ok: true, message: "ok" }),
    execute: async () => ({ answer: 42, text: "42" }),
    judge: async () => {
      throw new Error("Judge must stay disabled");
    },
    researcher: async () => {
      throw new Error("Unused");
    },
    ...overrides,
  };
}
