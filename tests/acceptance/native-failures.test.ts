import { supportedVersion } from "../fixtures/harness-version.js";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { createApplication } from "../../src/application/application.js";
import type { CommandName, CommandInput } from "../../src/contracts.js";
import { ConnectionService } from "../../src/runtime/connections.js";
import { createRuntime } from "../../src/runtime/index.js";
import { ProcessSupervisor } from "../../src/runtime/process-supervisor.js";
import { fixtureAgent, fixtureRuntime } from "../fixtures/application.js";

const agent = { ...fixtureAgent, harness: "claude" as const };
const usage = {
  input_tokens: 33,
  output_tokens: 11,
  cache_creation_input_tokens: 2,
  cache_read_input_tokens: 1,
};
const reported = {
  inputTokens: 36,
  outputTokens: 11,
  cachedInputTokens: 1,
  costUsd: 0.1,
};
const assistant = (content: object[]) => ({
  type: "assistant",
  message: { id: "message", usage, content },
});

async function setup(
  reply: string,
  ending?: "timeout" | "output_limit" | "interrupted" | "target_failure",
  sessionId: string | null = "fixture",
  trailingLine?: string,
) {
  const dataDirectory = await mkdtemp(join(tmpdir(), "aeh-native-failure-"));
  const local = createRuntime({ stateDirectory: dataDirectory });
  const runtime = fixtureRuntime({
    ...(ending && { execute: local.execute.bind(local) }),
    researcher: local.researcher.bind(local),
    summarizeActivity: local.summarizeActivity!.bind(local),
  });
  const app = await createApplication({ dataDirectory, runtime });
  let signalStart!: () => void;
  const started = new Promise<void>((resolve) => {
    signalStart = resolve;
  });
  const material = vi
    .spyOn(ConnectionService.prototype, "materialize")
    .mockResolvedValue({
      mcp: [],
      env: {},
      secrets: ["TEST_PRIVATE"],
    });
  const run = vi
    .spyOn(ProcessSupervisor.prototype, "run")
    .mockImplementation(async (spec) => {
      if (spec.args[0] === "--version") return supportedVersion;
      const emit = (packet: object) =>
        spec.onLine?.(
          JSON.stringify({ session_id: sessionId, ...packet }),
          () => {},
        );
      if (ending) {
        emit(
          assistant([
            {
              type: "tool_use",
              id: "call",
              name: "mcp__answer__submit_answer",
            },
          ]),
        );
        emit({
          type: "user",
          message: {
            content: [
              {
                type: "tool_result",
                tool_use_id: "call",
                content: "Answer recorded.",
              },
            ],
          },
        });
        await writeFile(join(spec.cwd, "answer.json"), '{"answer":42}');
      }
      emit(assistant([{ type: "text", text: reply }]));
      emit({ type: "result", usage, total_cost_usd: 0.1 });
      if (trailingLine) spec.onLine?.(trailingLine, () => {});
      signalStart();
      if (ending === "interrupted" && !spec.signal?.aborted)
        await new Promise<void>((resolve) =>
          spec.signal!.addEventListener("abort", () => resolve(), {
            once: true,
          }),
        );
      return {
        exitCode: ending ? 1 : 0,
        stdout: "",
        stderr: "",
        durationMs: 1,
        interrupted: ending === "interrupted",
        timedOut: ending === "timeout",
        outputLimited: ending === "output_limit",
      };
    });
  onTestFinished(async () => {
    await app.close();
    await local.close();
    run.mockRestore();
    material.mockRestore();
    await rm(dataDirectory, { recursive: true, force: true });
  });
  const execute = <K extends CommandName>(command: K, input: CommandInput<K>) =>
    app.execute<K>(command, input);
  const bank = await execute("banks.create", {
    name: "Question",
    questions: [{ id: "q", text: "Count?", expected: 42 }],
  });
  return {
    execute,
    waitForIdle: () => app.waitForIdle(),
    baseline: { agent, bankRevisionId: bank.id },
    started,
  };
}

it("does not launch a proposal when a later researcher packet is incomplete", async () => {
  const proposal = { ...agent, systemPrompt: "Candidate" };
  const stop = assistant([{ type: "text", text: '{"control":"stop"}' }]);
  const { execute, waitForIdle, baseline } = await setup(
    JSON.stringify({ control: "continue", proposal, reason: "Try this" }),
    undefined,
    "fixture",
    JSON.stringify(stop).slice(0, -1),
  );
  const { session } = await execute("research.launch", {
    baseline,
    researcher: agent,
    objective: "Improve",
    maxCandidates: 1,
  });
  await waitForIdle();
  const { session: final } = await execute("research.get", {
    sessionId: session.id,
  });
  expect(final.runIds).toEqual([session.baselineRunId]);
  expect(final.status).toBe("failed");
  expect(final.error).toMatch(/malformed protocol message/);
});

it.each([
  { kind: "valid", reply: '{"control":"stop","reason":"done"}' },
  { kind: "malformed", reply: "not a decision" },
  { kind: "invalid control", reply: '{"control":"unexpected"}' },
  { kind: "missing ID", reply: '{"control":"stop"}', sessionId: null },
])(
  "retains measured researcher usage for reply type $kind",
  async ({ kind, reply, sessionId }) => {
    const { execute, waitForIdle, baseline } = await setup(
      reply,
      undefined,
      sessionId,
    );
    const { session } = await execute("research.launch", {
      baseline,
      researcher: agent,
      objective: "Improve",
    });
    await waitForIdle();
    const { session: final } = await execute("research.get", {
      sessionId: session.id,
    });
    expect(final.status).toBe(kind === "valid" ? "completed" : "failed");
    expect(final.turns).toHaveLength(kind === "valid" ? 1 : 0);
    if (kind === "missing ID") expect(final.error).toMatch(/conversation ID/);
    else if (kind !== "valid")
      expect(final.error).toMatch(/researcher.*decision/);
    const view = await execute("runs.get", {
      runId: session.baselineRunId,
    });
    expect(view.performance?.researcher).toMatchObject(reported);
  },
);

it.each(["timeout", "output_limit", "interrupted", "target_failure"] as const)(
  "keeps redacted native evidence and usage without grading a target after %s",
  async (ending) => {
    const { execute, waitForIdle, baseline, started } = await setup(
      "Partial TEST_PRIVATE",
      ending,
    );
    const { run } = await execute("runs.launch", baseline);
    const runId = run.id;
    if (ending === "interrupted") {
      await started;
      await execute("runs.control", { runId, action: "halt" });
    }
    await waitForIdle();
    const view = await execute("runs.get", { runId });
    const detail = await execute("runs.attempt", {
      runId,
      attemptId: view.attempts[0]!.id,
    });
    expect(detail.attempt.status).toBe(
      ending === "interrupted" ? "interrupted" : "failed",
    );
    expect(detail.attempt.output).toBeUndefined();
    expect(detail.assessments).toHaveLength(0);
    expect(detail.attempt.failure).toMatchObject({
      code: ending,
      classification: { usage: reported },
      transport: {
        text: "Partial [REDACTED]",
        transcript: [
          { type: "assistant" },
          { type: "user" },
          { type: "assistant" },
          { type: "result" },
        ],
      },
    });
    expect(JSON.stringify(detail)).not.toContain("TEST_PRIVATE");
    expect(view.metrics?.tokens.modelCalls.value).toBe(1);
    expect(view.metrics?.tools.harnessCalls).toBe(1);
  },
);
