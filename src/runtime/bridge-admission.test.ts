import { expect, it, vi } from "vitest";
import type { AgentConfig } from "../contracts.js";
import { tmpdir } from "node:os";
import { invokeBedrock } from "./bedrock.js";
import { ProcessSupervisor } from "./process-supervisor.js";
import { createRuntime } from "./index.js";

const agent: AgentConfig = {
  harness: "bedrock",
  model: "fixture",
  systemPrompt: "Fixture",
  settings: {},
  tools: ["tableau.*"],
  connections: [
    {
      connectionId: "model",
      provider: "amazon-bedrock",
      settings: { region: "us-east-1" },
      credentialFields: ["apiKey"],
    },
    {
      connectionId: "tableau",
      provider: "tableau",
      settings: {},
      credentialFields: ["patValue"],
    },
  ],
};

it("refuses Bedrock targets that cannot fit their answer and connection servers", async () => {
  const runtime = createRuntime({
    stateDirectory: tmpdir(),
    maxConcurrency: 1,
  });
  vi.spyOn(runtime, "resolveAgent").mockResolvedValue(agent);
  try {
    await expect(
      runtime.resolveTarget({ kind: "managed", agent }),
    ).rejects.toThrow(/capacity/);
  } finally {
    vi.restoreAllMocks();
    await runtime.close();
  }
});

it("does not start any Bedrock bridge if another scope is holding part of its capacity", async () => {
  const launch = vi.fn(async () => {
    throw new Error("Unexpected bridge start");
  });
  const supervisor = new ProcessSupervisor({
    maxConcurrentInvocations: 2,
    driver: {
      capabilities: { hardDescendantLimit: false },
      recover: async () => ({ recovered: 0 }),
      prepare: async () => {},
      cleanup: async () => {},
      launch,
    },
  });
  await supervisor.recover();
  const other = await supervisor.reserve(1);
  const controller = new AbortController();
  try {
    const running = invokeBedrock({
      agent,
      role: "target",
      prompt: "Question",
      signal: controller.signal,
      supervisor,
      directory: tmpdir(),
      timeoutMs: 10000,
      sanitize: (x) => x,
      env: { AWS_BEARER_TOKEN_BEDROCK: "synthetic" },
      mcp: [
        {
          name: "tableau",
          command: process.execPath,
          args: [],
          tools: [],
          env: {},
        },
      ],
    });
    const outcome = expect(running).rejects.toBeDefined();
    await new Promise((resolve) => setImmediate(resolve));
    controller.abort();
    await outcome;
    expect(launch).not.toHaveBeenCalled();
    expect(supervisor.activeReservations).toBe(1);
  } finally {
    other.release();
    await supervisor.close();
  }
});
