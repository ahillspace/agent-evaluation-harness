import { supportedVersion } from "../fixtures/harness-version.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { createApplication } from "../../src/application/application.js";
import {
  jevProfileSettingsSchema,
  type CommandInput,
  type CommandName,
  type RuntimePort,
  type TargetOutput,
} from "../../src/contracts.js";
import { createRuntime, RuntimeFailure } from "../../src/runtime/index.js";
import { ConnectionService } from "../../src/runtime/connections.js";
import { ProcessSupervisor } from "../../src/runtime/process-supervisor.js";
import {
  fixtureAgent as agent,
  fixtureRuntime,
} from "../fixtures/application.js";

const judge = { enabled: true, agent };
const usage = { inputTokens: 17, outputTokens: 5, costUsd: 0.4 };
const question = { id: "q", text: "Count?", expected: 42 };
async function setup(overrides: Partial<RuntimePort> = {}) {
  const dataDirectory = await mkdtemp(join(tmpdir(), "aeh-llm-"));
  const local = createRuntime({ stateDirectory: dataDirectory });
  const invoke = vi
    .spyOn(
      local as unknown as {
        invoke(): Promise<{
          text: string;
          usage?: TargetOutput["usage"];
          secrets?: string[];
        }>;
      },
      "invoke",
    )
    .mockResolvedValue({ text: '{"verdict":true}', usage: undefined });
  const app = await createApplication({
    dataDirectory,
    runtime: fixtureRuntime({
      resolveAgent: local.resolveAgent.bind(local),
      judge: local.judge.bind(local),
      ...overrides,
    }),
  });
  onTestFinished(async () => {
    await app.close();
    await local.close();
    await rm(dataDirectory, { recursive: true, force: true });
  });
  const execute = <K extends CommandName>(command: K, input: CommandInput<K>) =>
    app.execute<K>(command, input);
  const bank = await execute("banks.create", {
    name: "Fixture",
    questions: [question],
  });
  return { execute, waitForIdle: () => app.waitForIdle(), bank, invoke };
}

it.each(["with", "without"])(
  "freezes only the model binding for original and saved judges %s a Tableau binding",
  async (mode) => {
    const { execute, waitForIdle, bank } = await setup();
    const version = vi
      .spyOn(ProcessSupervisor.prototype, "run")
      .mockResolvedValue(supportedVersion);
    onTestFinished(() => version.mockRestore());
    const model = { connectionId: "model", provider: "anthropic" };
    const tableau = { connectionId: "data", provider: "tableau" };
    const freeze = vi
      .spyOn(ConnectionService.prototype, "freeze")
      .mockImplementation(async (binding) => binding);
    const material = vi
      .spyOn(ConnectionService.prototype, "materialize")
      .mockResolvedValue({ mcp: [], env: {}, secrets: [] });
    onTestFinished(() => {
      freeze.mockRestore();
      material.mockRestore();
    });
    const selected = {
      enabled: true,
      agent: {
        ...agent,
        harness: "claude",
        tools: ["lookup"],
        connections: mode === "with" ? [tableau, model] : [model],
      },
    };
    const { run } = await execute("runs.launch", {
      bankRevisionId: bank.id,
      agent,
      judge: selected,
    });
    await waitForIdle();
    const saved = await execute("runs.assess", {
      runId: run.id,
      name: "Rejudge",
      source: "llm",
      judge: selected,
    });
    expect(freeze.mock.calls.map(([binding]) => binding.connectionId)).toEqual([
      "model",
      "model",
    ]);
    expect(run.manifest.judge.agent).toMatchObject({
      tools: [],
      connections: [model],
    });
    expect(saved.configuration.judge).toEqual(run.manifest.judge);
    expect(saved.coverage.correct).toBe(1);
  },
);

it.each(["valid", "invalid", "provider"] as const)(
  "preserves the %s judge result and provider usage independently on both paths",
  async (kind) => {
    const { execute, waitForIdle, bank, invoke } = await setup();
    if (kind === "invalid")
      invoke.mockResolvedValue({
        text: '{"verdict":"unknown","explanation":"TEST_TOKEN"}',
        secrets: ["TEST_TOKEN"],
        usage,
      });
    if (kind === "provider")
      invoke.mockRejectedValue(
        new RuntimeFailure(
          "target_failure",
          "Provider error.",
          {
            category: "harness",
            transient: false,
            retrySafety: "unknown",
            usage,
          },
          { text: "Safe provider evidence" },
        ),
      );
    const { run } = await execute("runs.launch", {
      agent,
      bankRevisionId: bank.id,
      judge,
    });
    await waitForIdle();
    const runId = run.id;
    const saved = await execute("runs.assess", {
      runId,
      name: "Again",
      source: "llm",
    });
    for (const passId of ["original_llm_" + runId, saved.id]) {
      const pass = await execute("runs.export-assessment", {
        runId,
        passId,
      });
      const result = pass.judgments[0]!;
      expect(result.request).toBeDefined();
      if (kind === "valid") {
        expect(result).toMatchObject({
          status: "correct",
          response: { verdict: true },
        });
        expect(result.usage).toBeUndefined();
      } else {
        expect(result).toMatchObject({ status: "error", usage });
        expect(result.response).toMatchObject({
          text: expect.stringContaining(
            kind === "invalid" ? "unknown" : "Safe provider evidence",
          ),
        });
        expect(JSON.stringify(result)).not.toContain("TEST_TOKEN");
      }
    }
    const view = await execute("runs.get", { runId });
    expect(view.performance?.judge).toMatchObject({
      calls: 2,
      inputTokens: kind === "valid" ? null : 34,
      costUsd: kind === "valid" ? null : 0.8,
    });
  },
);

it.each(["interrupted", "timedOut", "outputLimited"] as const)(
  "exports redacted partial judge evidence when the supervisor reports %s",
  async (ending) => {
    const { execute, waitForIdle, bank, invoke } = await setup();
    invoke.mockRestore();
    const material = vi
      .spyOn(ConnectionService.prototype, "materialize")
      .mockResolvedValue({ mcp: [], env: {}, secrets: ["FIXTURE_PRIVATE"] });
    const process = vi
      .spyOn(ProcessSupervisor.prototype, "run")
      .mockImplementation(async (spec) => {
        if (spec.args[0] === "--version") return supportedVersion;
        const content = [
          { type: "text", text: "Partial answer FIXTURE_PRIVATE" },
        ];
        const events = [
          { type: "assistant", message: { id: "judge", content } },
          {
            type: "result",
            subtype: "error_max_turns",
            is_error: true,
            usage: { input_tokens: 12, output_tokens: 3 },
            total_cost_usd: 0.4,
          },
        ];
        for (const event of events)
          spec.onLine?.(JSON.stringify(event), () => {});
        return {
          exitCode: 1,
          stdout: "",
          stderr: "",
          interrupted: ending === "interrupted",
          timedOut: ending === "timedOut",
          outputLimited: ending === "outputLimited",
          durationMs: 1,
        };
      });
    onTestFinished(() => {
      process.mockRestore();
      material.mockRestore();
    });
    const { run } = await execute("runs.launch", {
      bankRevisionId: bank.id,
      agent,
      judge: { enabled: true, agent: { ...agent, harness: "claude" } },
    });
    await waitForIdle();
    const runId = run.id;
    const saved = await execute("runs.assess", {
      runId,
      name: ending,
      source: "llm",
    });
    for (const passId of ["original_llm_" + runId, saved.id]) {
      const pass = await execute("runs.export-assessment", { runId, passId });
      const result = pass.judgments[0]!;
      expect(result).toMatchObject({
        status: "error",
        usage: { inputTokens: 12, outputTokens: 3, costUsd: 0.4 },
        response: {
          text: "Partial answer [REDACTED]",
          transcript: [{ type: "assistant" }, { type: "result" }],
        },
      });
      expect(JSON.stringify(result)).not.toContain("FIXTURE_PRIVATE");
      expect(pass.coverage.judged).toBe(0);
    }
  },
);

it("rejects repeated verdicts before scoring and preserves nested custom evidence", async () => {
  const { execute, waitForIdle, bank, invoke } = await setup();
  const original = '{"verdict":false,"verdict":true}';
  const saved = '```json\n{"verdict":true,"v\\u0065rdict":false}\n```';
  invoke
    .mockResolvedValueOnce({ text: original, usage })
    .mockResolvedValueOnce({ text: saved, usage })
    .mockResolvedValueOnce({
      text: '{"verdict":true,"custom":{"verdict":false}}',
    });
  const { run } = await execute("runs.launch", {
    agent,
    bankRevisionId: bank.id,
    judge,
  });
  await waitForIdle();
  const runId = run.id;
  const pass = await execute("runs.assess", {
    runId,
    source: "llm",
    name: "Again",
  });
  for (const [passId, text] of [
    ["original_llm_" + runId, original],
    [pass.id, saved],
  ] as const) {
    const exported = await execute("runs.export-assessment", { runId, passId });
    expect(exported.coverage).toMatchObject({ judged: 0, errors: 1 });
    expect(exported.judgments[0]).toMatchObject({
      status: "error",
      response: { text },
      usage,
    });
  }
  const retry = await execute("runs.retry-assessment", {
    runId,
    passId: pass.id,
  });
  expect(retry.judgments[0]).toMatchObject({
    status: "correct",
    response: { verdict: true, custom: { verdict: false } },
  });
});

it("requires a declaration for an independent external judge system prompt", async () => {
  const { execute, waitForIdle, bank, invoke } = await setup({
    execute: async () => ({
      answer: 42,
      text: "42",
      evidenceScope: "answer-only",
    }),
  });
  const launch = {
    target: {
      kind: "external" as const,
      adapterId: "fixture",
      adapterVersion: 1,
      name: "Fixture",
      configuration: {},
    },
    bankRevisionId: bank.id,
  };
  const independent = {
    enabled: true,
    agent: { ...agent, systemPrompt: "Require an exact numeric answer." },
  };
  await expect(
    execute("runs.launch", { ...launch, judge: independent }),
  ).rejects.toMatchObject({ code: "unsupported_evidence" });
  const { run } = await execute("runs.launch", launch);
  await waitForIdle();
  const pass = await execute("runs.assess", {
    runId: run.id,
    source: "llm",
    name: "Unspecified",
    judge: independent,
  });
  expect(pass.judgments[0]).toMatchObject({ reason: "unsupported_evidence" });
  expect(pass.retryableJudgments).toBe(0);
  expect(invoke).not.toHaveBeenCalled();
  const declared = await execute("runs.assess", {
    runId: run.id,
    source: "llm",
    name: "Declared",
    judge: { ...independent, evidenceRequirement: "answer" },
  });
  expect(declared.coverage.judged).toBe(1);
});

it("uses the frozen task and answer-only scope for external default judge retries and saved calls", async () => {
  const judgeCall = vi
    .fn<RuntimePort["judge"]>()
    .mockRejectedValueOnce(new Error("temporary"))
    .mockResolvedValue({ verdict: null });
  const { execute, waitForIdle, bank } = await setup({
    judge: judgeCall,
    execute: async () => ({
      answer: 42,
      text: "42",
      evidenceScope: "answer-only",
    }),
  });
  const { run } = await execute("runs.launch", {
    target: {
      kind: "external",
      adapterId: "fixture",
      adapterVersion: 1,
      name: "Fixture",
      configuration: {},
    },
    bankRevisionId: bank.id,
    judge: {
      enabled: true,
      agent: { harness: agent.harness, model: agent.model },
    },
  });
  await waitForIdle();
  const runId = run.id;
  const retry = await execute("runs.retry-assessment", {
    runId,
    passId: "original_llm_" + runId,
  });
  const saved = await execute("runs.assess", {
    runId,
    source: "llm",
    name: "Again",
  });
  expect(judgeCall).toHaveBeenCalledTimes(3);
  const original = await execute("runs.export-assessment", {
    runId,
    passId: "original_llm_" + runId,
  });
  const request = original.judgments[0]!.request;
  expect(request).toMatchObject({
    observationLevel: "answer-only",
    question: {
      evaluationGuidance: expect.stringContaining("Numeric tolerance"),
    },
  });
  for (const pass of [retry, saved]) {
    expect(pass.judgments[0]).toMatchObject({
      status: "unjudged",
      request,
      response: { verdict: null },
    });
    expect(pass.retryableJudgments).toBe(0);
  }
  for (const [
    { configuration, observationLevel, question, expected, answer },
  ] of judgeCall.mock.calls)
    expect({
      configuration,
      observationLevel,
      question,
      expected,
      answer,
    }).toEqual(request);
  const incompatible = await execute("runs.assess", {
    runId,
    source: "llm",
    name: "Free-form",
    judge: { ...judge, instructions: "Verify tool use." },
  });
  expect(incompatible.retryableJudgments).toBe(0);
  expect(judgeCall).toHaveBeenCalledTimes(3);
});

it("declines activity-dependent evaluation on managed answers before admission", async () => {
  const { execute, waitForIdle, bank, invoke } = await setup();
  const incompatible = {
    ...judge,
    evidenceRequirement: "internal-activity" as const,
  };
  const launch = { agent, bankRevisionId: bank.id };
  await expect(
    execute("runs.launch", {
      ...launch,
      judge: incompatible,
    }),
  ).rejects.toMatchObject({ code: "unsupported_evidence" });
  const { run } = await execute("runs.launch", launch);
  await waitForIdle();
  const pass = await execute("runs.assess", {
    runId: run.id,
    name: "Trace",
    source: "llm",
    judge: incompatible,
  });
  expect(pass.judgments[0]).toMatchObject({ reason: "unsupported_evidence" });
  expect(pass.retryableJudgments).toBe(0);
  expect(invoke).not.toHaveBeenCalled();
});

it("skips excluded questions for both judges and reuses the frozen task for saved Jev", async () => {
  const evaluate = vi
    .fn<NonNullable<RuntimePort["classifier"]>["evaluate"]>()
    .mockRejectedValue(new Error("offline"));
  const { execute, waitForIdle, invoke } = await setup({
    classifier: {
      resolveConnection: async (connectionId) => ({
        connectionId,
        provider: "typesafe",
        settings: {},
        credentialFields: ["apiKey"],
      }),
      evaluate,
    },
  });
  const bank = await execute("banks.create", {
    name: "One excluded",
    questions: [question, { ...question, id: "excluded" }],
    evaluator: {
      questionOverrides: {
        excluded: {
          referenceDisposition: "needs_review",
          referenceNote: "Check",
        },
      },
    },
  });
  await execute("jev.profiles.publish", {
    bankId: bank.bankId,
    name: "Fixture",
    settings: jevProfileSettingsSchema.parse({}),
  });
  const { run } = await execute("runs.launch", {
    bankRevisionId: bank.id,
    agent,
    judge,
    jevJudge: { connectionId: "typesafe" },
  });
  await waitForIdle();
  await execute("runs.assess", {
    runId: run.id,
    source: "jev",
    name: "Saved Jev",
  });
  expect(invoke).toHaveBeenCalledTimes(1);
  expect(evaluate).toHaveBeenCalledTimes(2);
  expect(evaluate.mock.calls[1]![0].evidence.question).toEqual(
    evaluate.mock.calls[0]![0].evidence.question,
  );
});

it("records native model configuration against the originating judge pass", async () => {
  const { execute, waitForIdle, bank } = await setup({
    judge: async ({ onConfigured }) => {
      onConfigured?.({ model: "fixture" });
      return { verdict: true };
    },
  });
  const { run } = await execute("runs.launch", {
    bankRevisionId: bank.id,
    agent,
    judge,
  });
  await waitForIdle();
  const runId = run.id;
  const saved = await execute("runs.assess", {
    runId,
    source: "llm",
    name: "Saved",
  });
  const { events } = await execute("runs.attempt-events", {
    runId,
    attemptId: saved.judgments[0]!.attemptId!,
  });
  expect(
    events.filter((e) => e.type === "judge.configured").map((e) => e.data),
  ).toEqual(
    ["original_llm_" + runId, saved.id].map((passId) => ({
      passId,
      configuration: { model: "fixture" },
    })),
  );
});

it("keeps research and exported LLM accuracy aligned when usage is missing", async () => {
  const researcher = vi.fn<RuntimePort["researcher"]>().mockResolvedValue({
    message: "Done",
    decision: "stop",
    conversationId: "fixture",
  });
  const { execute, waitForIdle, bank } = await setup({ researcher });
  const { session } = await execute("research.launch", {
    baseline: { bankRevisionId: bank.id, agent, judge },
    researcher: agent,
    objective: "Test",
    selectionMetric: "llm",
  });
  await waitForIdle();
  const runId = session.baselineRunId;
  const original = await execute("runs.export-assessment", {
    runId,
    passId: "original_llm_" + runId,
  });
  expect(original.coverage).toMatchObject({ correct: 1, judged: 1, errors: 0 });
  expect(
    JSON.parse(researcher.mock.calls[0]![0].message).baselineRun,
  ).toMatchObject({ correct: 1, judged: 1 });
});
