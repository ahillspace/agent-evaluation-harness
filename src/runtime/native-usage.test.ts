import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { expect, it, vi } from "vitest";
import { fixtureAgent } from "../../tests/fixtures/application.js";
import { supportedVersion } from "../../tests/fixtures/harness-version.js";
import { researchBudgetReason } from "../domain/research-budget.js";
import { createRuntime } from "./index.js";
import { ProcessSupervisor } from "./process-supervisor.js";
import { HarnessUsage } from "./usage.js";

vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  return { ...fs, rm: vi.fn(fs.rm) };
});

const usage = {
  input_tokens: 13,
  cache_read_input_tokens: 6,
  cache_creation_input_tokens: 0,
  output_tokens: 7,
};
const measured = {
  inputTokens: 19,
  cachedInputTokens: 6,
  outputTokens: 7,
  costUsd: 0.25,
};

it.each([
  ["interrupted", "interrupted"],
  ["process cleanup", "cleanup_failed"],
  ["tool directory cleanup", "cleanup_failed"],
  ["judge directory cleanup", "cleanup_failed"],
  ["multiple cleanup failures", "cleanup_failed"],
  ["continuity", "continuity_failed"],
  ["cost-only", "target_failure"],
] as const)(
  "retains native usage on %s after receiving a Claude result",
  async (failure, code) => {
    const directory = await mkdtemp(join(tmpdir(), "native-usage-"));
    const runtime = createRuntime({ stateDirectory: directory });
    const controller = new AbortController();
    const fs =
      await vi.importActual<typeof import("node:fs/promises")>(
        "node:fs/promises",
      );
    vi.mocked(rm).mockImplementation(async (path, options) => {
      await fs.rm(path, options);
      const name = basename(String(path));
      if (
        failure === "multiple cleanup failures" ||
        (failure === "tool directory cleanup" && name.startsWith("tools-")) ||
        (failure === "judge directory cleanup" && name.startsWith("aeh-judge-"))
      )
        throw Object.assign(new Error("Cannot remove"), { code: "EACCES" });
    });
    const run = vi
      .spyOn(ProcessSupervisor.prototype, "run")
      .mockImplementation(async (spec) => {
        if (spec.args[0] === "--version") return supportedVersion;
        const send = (event: unknown) =>
          spec.onLine?.(JSON.stringify(event), () => {});
        send({ type: "system", session_id: "one" });
        send({
          type: "assistant",
          message: { content: [{ type: "text", text: '{"verdict":true}' }] },
        });
        send({
          type: "result",
          total_cost_usd: 0.25,
          ...(failure === "cost-only" ? { is_error: true } : { usage }),
        });
        if (failure === "interrupted") controller.abort();
        if (
          failure === "process cleanup" ||
          failure === "multiple cleanup failures"
        )
          throw Object.assign(new Error("Process cleanup failed"), {
            code: "cleanup_failed",
          });
        if (failure === "continuity")
          send({ type: "system", session_id: "two" });
        return supportedVersion;
      });
    try {
      const judge = runtime.judge({
        configuration: {
          enabled: true,
          agent: { ...fixtureAgent, harness: "claude" },
          instructions: "Judge.",
        },
        question: { id: "q", text: "Q", tags: [] },
        expected: 42,
        answer: 42,
        artifactDirectory: directory,
        signal: controller.signal,
        timeoutMs: 5000,
      });
      await expect(judge).rejects.toMatchObject({
        code,
        ...(failure === "multiple cleanup failures"
          ? { message: "Process cleanup failed" }
          : {}),
        executionFailure: {
          usage: failure === "cost-only" ? { costUsd: 0.25 } : measured,
        },
        evidence: {
          transcript: expect.arrayContaining([
            expect.objectContaining({ type: "result" }),
          ]),
        },
      });
    } finally {
      vi.mocked(rm).mockReset();
      run.mockRestore();
      await runtime.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
);

it("preserves a complete Claude charge when only the output is unavailable", () => {
  const report = HarnessUsage.replay("claude", [
    { ...usage, output_tokens: undefined, cost: 0.25 },
  ]);
  expect(report).toEqual({
    inputTokens: 19,
    cachedInputTokens: 6,
    costUsd: 0.25,
  });
  const session = {
    id: "s",
    runIds: [],
    createdAt: new Date().toISOString(),
    configuration: {
      maxDurationMs: 60000,
      maxTargetInvocations: 2,
      maxCostUsd: 1,
    },
  };
  expect(researchBudgetReason(session, 1, [report])).toBeUndefined();
  expect(
    researchBudgetReason(
      {
        ...session,
        configuration: { ...session.configuration, maxTotalTokens: 100 },
      },
      1,
      [report],
    ),
  ).toMatch(/Token usage is unavailable/);
  expect(
    HarnessUsage.replay("claude", [
      { ...usage, input_tokens: -1, cost: 0.1 },
      { ...usage, cost: 0.2 },
    ]),
  ).toEqual({ outputTokens: 14, cachedInputTokens: 12, costUsd: 0.3 });
});
