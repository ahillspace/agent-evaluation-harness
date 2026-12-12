import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { fixtureAgent } from "../../tests/fixtures/application.js";
import { createRuntime } from "./index.js";

it("rejects conflicting researcher decisions while retaining measured usage", async () => {
  const directory = await mkdtemp(join(tmpdir(), "aeh-duplicate-decision-"));
  const runtime = createRuntime({ stateDirectory: directory });
  const usage = { inputTokens: 17, outputTokens: 5 };
  vi.spyOn(
    runtime as unknown as { invoke(): Promise<unknown> },
    "invoke",
  ).mockResolvedValue({
    text: '{"disposition":"discard","disposition":"keep","control":"stop"}',
    conversationId: "fixture",
    secrets: [],
    usage,
  });
  try {
    await expect(
      runtime.researcher({
        sessionId: "fixture",
        configuration: fixtureAgent,
        message: "Review the last run",
        artifactDirectory: directory,
        timeoutMs: 1000,
        signal: new AbortController().signal,
        onEvent: () => {},
        readEvidence: async () => ({}),
      }),
    ).rejects.toMatchObject({
      code: "invalid_research_response",
      executionFailure: { usage },
    });
  } finally {
    await runtime.close();
    await rm(directory, { recursive: true, force: true });
  }
});
