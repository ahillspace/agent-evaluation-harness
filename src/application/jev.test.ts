import { targetFixture } from "../../tests/fixtures/runtime-targets.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import {
  agentSchema,
  jevProfileSettingsSchema,
  type RuntimePort,
  type JudgeEvidence,
} from "../contracts.js";
import { createApplication } from "./application.js";
import { Database } from "../storage/database.js";
import { measurePass } from "./assessment-passes.js";
import { digest } from "../domain/identity.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
async function setup() {
  const directory = await mkdtemp(join(tmpdir(), "aeh-jev-"));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  let targetCalls = 0,
    judgeCalls = 0,
    llmCalls = 0;
  const evidence: JudgeEvidence[] = [];
  const runtime: RuntimePort = {
    ...targetFixture,
    resolveAgent: async (agent) => agent,
    recover: async () => ({ recovered: [], errors: [] }),
    close: async () => {},
    discover: async () => ({
      harnesses: [],
      connectionProviders: [],
      maxConcurrency: 1,
    }),
    listConnections: async () => [],
    saveConnection: async () => {
      throw new Error("Unused");
    },
    deleteConnection: async () => {},
    testConnection: async () => ({ ok: true, message: "ok" }),
    execute: async (input) => {
      targetCalls++;
      input.onEvent({
        type: "tool.completed",
        message: "Result",
        data: { answer: 42 },
      });
      return {
        answer: 42,
        text: "42",
        transcript: [{ tool: "query", result: 42 }],
        usage: { inputTokens: 10, outputTokens: 1, costUsd: 0.01 },
      };
    },
    judge: async () => {
      llmCalls++;
      return {
        verdict: true,
        explanation: "PREVIOUS_JUDGE_SENTINEL",
        usage: { inputTokens: 5, outputTokens: 1, costUsd: 0.01 },
      };
    },
    researcher: async () => {
      throw new Error("Unused");
    },
    classifier: {
      resolveConnection: async (connectionId) => ({
        connectionId,
        provider: "typesafe",
        settings: {},
        credentialFields: ["apiKey"],
      }),
      evaluate: async (input) => {
        judgeCalls++;
        evidence.push(input.evidence);
        const request = JSON.parse(
          JSON.stringify({
            state: input.evidence,
            model: input.configuration.model,
            questions: input.criteria.checks,
          }),
        );
        input.onRequest(request);
        return {
          request,
          response: { model: "jev-1.13.0", answers: {} },
          model: "jev-1.13.0",
          checks: {
            answer: {
              choice: "acceptable",
              probabilities: {
                acceptable: 0.9,
                incorrect: 0.05,
                insufficient_evidence: 0.05,
              },
              confidence: 0.9,
            },
            evidence: {
              choice: "supported",
              probabilities: {
                supported: 0.9,
                contradicted: 0.05,
                insufficient_evidence: 0.05,
              },
              confidence: 0.9,
            },
            reference: {
              choice: "consistent",
              probabilities: {
                consistent: 0.9,
                suspected_issue: 0.05,
                unknown: 0.05,
              },
              confidence: 0.9,
            },
          },
          usage: { inputTokens: 20, outputTokens: 1, costUsd: 0.001 },
        };
      },
    },
  };
  const app = await createApplication({ dataDirectory: directory, runtime });
  cleanups.push(() => app.close());
  const bank = await app.execute("banks.create", {
    name: "Bank",
    questions: [{ id: "q1", text: "Answer?", expected: 42 }],
  });
  const profile = await app.execute("jev.profiles.publish", {
    bankId: bank.bankId,
    name: "Default Jev",
    settings: jevProfileSettingsSchema.parse({}),
  });
  const agent = agentSchema.parse({ harness: "codex", model: "fixture" });
  return {
    directory,
    app,
    bank,
    profile,
    agent,
    evidence,
    runtime,
    counts: () => ({ targetCalls, judgeCalls, llmCalls }),
  };
}

it("freezes independent Jev and LLM judges and publishes saved-evidence previews without target or judge reruns", async () => {
  const { app, bank, profile, agent, evidence, counts } = await setup();
  const launched = await app.execute("runs.launch", {
    bankRevisionId: bank.id,
    agent,
    judge: { enabled: true, agent },
    jevJudge: { connectionId: "typesafe" },
  });
  await app.waitForIdle();
  const run = await app.execute("runs.get", { runId: launched.run.id });
  expect(run.jevAssessments).toHaveLength(1);
  expect(run.run.manifest.jevJudge?.profile.id).toBe(profile.id);
  expect(counts()).toEqual({ targetCalls: 1, judgeCalls: 1, llmCalls: 1 });
  expect(evidence[0]?.schemaVersion).toBe(2);
  expect(evidence[0]).not.toHaveProperty("trace");
  expect(JSON.stringify(evidence)).not.toContain("PREVIOUS_JUDGE_SENTINEL");
  expect(evidence[0]?.referenceCriteria).toMatchObject({
    absoluteTolerance: 0.000001,
  });
  await app.execute("jev.profiles.publish", {
    bankId: bank.bankId,
    name: "Changed",
    settings: jevProfileSettingsSchema.parse({
      instructions: "Changed instructions",
    }),
  });
  const preview = await app.execute("jev.preview", {
    runId: run.run.id,
    attemptId: run.attempts[0]!.id,
    idempotencyKey: "once",
  });
  expect(preview.configuration.profile.id).toBe(profile.id);
  expect(preview.published).toBe(false);
  expect(preview.status).toBe("completed");
  const repeated = await app.execute("jev.preview", {
    runId: run.run.id,
    attemptId: run.attempts[0]!.id,
    idempotencyKey: "once",
  });
  expect(repeated.id).toBe(preview.id);
  const published = await app.execute("jev.publish", {
    assessmentId: preview.id,
  });
  expect(published.published).toBe(true);
  expect(published.request).toEqual(preview.request);
  expect(counts()).toEqual({ targetCalls: 1, judgeCalls: 2, llmCalls: 1 });
  const after = await app.execute("runs.get", { runId: run.run.id });
  expect(after.scoreSets).toEqual(run.scoreSets);
  expect(JSON.stringify(after.jevAssessments)).not.toContain('"request"');
  expect(after.jevAssessments).toHaveLength(2);
});

it("preserves completed judge records and recovers pending requests without another provider call", async () => {
  const { app, bank, agent, directory, runtime, counts } = await setup();
  const launched = await app.execute("runs.launch", {
    bankRevisionId: bank.id,
    agent,
    jevJudge: { connectionId: "typesafe" },
  });
  await app.waitForIdle();
  const view = await app.execute("runs.get", { runId: launched.run.id });
  const completed = await app.execute("jev.get", {
    assessmentId: view.jevAssessments[0]!.id,
  });
  await app.close();
  const db = new Database(join(directory, "workspace.sqlite"));
  expect(() =>
    db.update("jevAssessment", { ...completed, response: { changed: true } }),
  ).toThrow(/immutable/);
  expect(() =>
    db.update("jevAssessment", { ...completed, published: false }),
  ).toThrow(/unpublished/);
  const {
    checks: _checks,
    response: _response,
    usage: _usage,
    finishedAt: _finishedAt,
    ...pending
  } = completed;
  db.insert("jevAssessment", {
    ...pending,
    id: "pending-request",
    kind: "rejudge",
    status: "pending",
    published: false,
  });
  const legacyEvidence: JudgeEvidence = {
    ...completed.evidence,
    schemaVersion: 1,
    finalText: "Historical final response",
    startedAt: "2026-01-01T00:00:00.000Z",
    finishedAt: "2026-01-01T00:00:01.000Z",
    trace: {
      format: "provider_transcript",
      entries: [{ historical: "tool trace" }],
    },
  };
  const legacy = {
    ...completed,
    id: "legacy-completed-request",
    kind: "rejudge" as const,
    evidence: legacyEvidence,
    evidenceHash: digest(legacyEvidence),
  };
  db.insert("jevAssessment", legacy);
  db.close();
  const restarted = await createApplication({
    dataDirectory: directory,
    runtime,
  });
  cleanups.push(() => restarted.close());
  expect(
    await restarted.execute("jev.get", { assessmentId: legacy.id }),
  ).toEqual(legacy);
  const recovered = await restarted.execute("jev.get", {
    assessmentId: "pending-request",
  });
  expect(recovered.status).toBe("error");
  expect(recovered.error?.code).toBe("interrupted");
  expect(recovered.request).toEqual(completed.request);
  expect(recovered.usage).toBeUndefined();
  expect(counts().judgeCalls).toBe(1);
});

it("counts Jev usage in research budgets before admitting a researcher turn", async () => {
  const { app, bank, agent, counts } = await setup();
  const research = await app.execute("research.launch", {
    baseline: {
      bankRevisionId: bank.id,
      agent,
      jevJudge: { connectionId: "typesafe" },
    },
    researcher: agent,
    objective: "Improve accuracy",
    maxTotalTokens: 20,
  });
  await app.waitForIdle();
  const view = await app.execute("research.get", {
    sessionId: research.session.id,
  });
  expect(view.session.status).toBe("completed");
  expect(view.session.turns).toHaveLength(0);
  expect(view.events.some((event) => /Token budget/.test(event.message))).toBe(
    true,
  );
  expect(counts()).toEqual({ targetCalls: 1, judgeCalls: 1, llmCalls: 0 });
});

it("counts a low-confidence answer verdict in research selection while retaining its review warning", async () => {
  const { app, bank, agent, runtime, counts } = await setup();
  const evaluate = runtime.classifier!.evaluate;
  runtime.classifier!.evaluate = async (input) => {
    const result = await evaluate(input);
    result.checks.answer = {
      choice: "incorrect",
      confidence: 0.2,
      probabilities: {
        acceptable: 0.05,
        incorrect: 0.9,
        insufficient_evidence: 0.05,
      },
    };
    result.checks.evidence = {
      ...result.checks.evidence!,
      choice: "contradicted",
      confidence: 0.2,
    };
    return result;
  };
  let baselineMetrics: unknown;
  runtime.researcher = async (input) => {
    baselineMetrics = JSON.parse(input.message).baselineRun;
    input.onEvent({
      type: "conversation.created",
      message: "Research ready",
      data: { conversationId: "jev-confidence-research" },
    });
    return {
      conversationId: "jev-confidence-research",
      message: "Stop after inspecting the baseline.",
      decision: "stop",
    };
  };
  const research = await app.execute("research.launch", {
    baseline: {
      bankRevisionId: bank.id,
      agent,
      jevJudge: { connectionId: "typesafe" },
    },
    researcher: agent,
    objective: "Improve answer correctness",
    selectionMetric: "jev",
  });
  await app.waitForIdle();
  expect(baselineMetrics).toMatchObject({
    metric: "jev",
    correct: 0,
    judged: 1,
    eligible: 1,
    accuracy: 0,
    coverage: 1,
  });
  const view = await app.execute("research.get", {
    sessionId: research.session.id,
  });
  expect(view.session.status).toBe("completed");
  expect(view.session.turns).toHaveLength(1);
  const baseline = await app.execute("runs.get", {
    runId: view.session.currentRunId!,
  });
  expect(baseline.jevAssessments[0]?.reviewRequired).toBe(true);
  expect(counts()).toEqual({ targetCalls: 1, judgeCalls: 1, llmCalls: 0 });
});

it("reprojects a legacy saved Jev pass without changing history or invoking providers", async () => {
  const { app, bank, agent, runtime, counts, directory } = await setup();
  const evaluate = runtime.classifier!.evaluate;
  runtime.classifier!.evaluate = async (input) => {
    const result = await evaluate(input);
    result.checks.evidence = {
      ...result.checks.evidence!,
      choice: "insufficient_evidence",
      confidence: 0.2,
    };
    return result;
  };
  const launched = await app.execute("runs.launch", {
    bankRevisionId: bank.id,
    agent,
    jevJudge: { connectionId: "typesafe" },
  });
  await app.waitForIdle();
  const runId = launched.run.id;
  const original = await app.execute("runs.assessment", {
    runId,
    passId: `original_jev_${runId}`,
  });
  const legacy = measurePass({
    ...original,
    id: "legacy-review-veto",
    judgments: original.judgments.map(
      ({ request: _request, response: _response, ...judgment }) => ({
        ...judgment,
        status: "unjudged",
        explanation: "Legacy independent review veto.",
      }),
    ),
  });
  const db = new Database(join(directory, "workspace.sqlite"));
  db.insert("assessmentPass", legacy);
  const recorded = db.require(
    "jevAssessment",
    legacy.judgments[0]!.jevAssessmentId!,
  );
  const before = counts();
  try {
    const input = {
      runId,
      passId: legacy.id,
      name: "Answer confidence projection",
    };
    const previousProjection = {
      ...legacy,
      id: `pass_reproject_${digest({
        parentPassId: legacy.id,
        name: input.name,
        policyVersion: 1,
      }).slice(0, 24)}`,
      parentPassId: legacy.id,
      name: input.name,
    };
    db.insert("assessmentPass", previousProjection);
    const projected = await app.execute("runs.reproject-jev", input);
    expect(projected.id).not.toBe(previousProjection.id);
    expect(projected).toMatchObject({
      parentPassId: legacy.id,
      status: "completed",
      source: "jev",
      coverage: { judged: 1, correct: 1, unjudged: 0 },
    });
    expect(projected.judgments[0]?.jevAssessmentId).toBe(recorded.id);
    expect(projected.judgments[0]).not.toHaveProperty("request");
    expect(projected.judgments[0]).not.toHaveProperty("response");
    expect(await app.execute("runs.reproject-jev", input)).toEqual(projected);
    expect(db.require("assessmentPass", legacy.id)).toEqual(legacy);
    expect(db.require("assessmentPass", previousProjection.id)).toEqual(
      previousProjection,
    );
    expect(db.require("jevAssessment", recorded.id)).toEqual(recorded);
    expect(counts()).toEqual(before);

    db.insert("assessmentPass", {
      ...legacy,
      id: "wrong-run-jev",
      runId: "another-run",
    });
    await expect(
      app.execute("runs.reproject-jev", { ...input, passId: "wrong-run-jev" }),
    ).rejects.toThrow("belong");
    db.insert("assessmentPass", {
      ...legacy,
      id: "reviewed-jev",
      judgments: [
        {
          ...legacy.judgments[0]!,
          review: {
            reviewer: "user",
            note: "Reviewed",
            previousStatus: "unjudged",
            createdAt: legacy.createdAt,
          },
        },
      ],
    });
    await expect(
      app.execute("runs.reproject-jev", { ...input, passId: "reviewed-jev" }),
    ).rejects.toThrow("unreviewed");
    db.insert(
      "assessmentPass",
      measurePass({
        ...legacy,
        id: "excluded-jev",
        basis: {
          ...legacy.basis,
          eligibleResultIds: [],
          excludedResultIds: [legacy.judgments[0]!.resultId],
        },
        judgments: [{ ...legacy.judgments[0]!, status: "excluded" }],
      }),
    );
    expect(
      (
        await app.execute("runs.reproject-jev", {
          ...input,
          passId: "excluded-jev",
        })
      ).judgments[0]?.status,
    ).toBe("excluded");

    db.insert("assessmentPass", {
      ...legacy,
      id: "not-jev",
      source: "deterministic",
    });
    await expect(
      app.execute("runs.reproject-jev", { ...input, passId: "not-jev" }),
    ).rejects.toThrow("Jev");
    db.insert("assessmentPass", {
      ...legacy,
      id: "running-jev",
      status: "running",
    });
    await expect(
      app.execute("runs.reproject-jev", { ...input, passId: "running-jev" }),
    ).rejects.toThrow("completed");
    db.insert("assessmentPass", {
      ...legacy,
      id: "missing-jev-record",
      judgments: [{ ...legacy.judgments[0]!, jevAssessmentId: "missing" }],
    });
    await expect(
      app.execute("runs.reproject-jev", {
        ...input,
        passId: "missing-jev-record",
      }),
    ).rejects.toThrow("classification");
    db.insert("assessmentPass", {
      ...legacy,
      id: "mismatched-jev-record",
      judgments: [{ ...legacy.judgments[0]!, attemptId: "different-attempt" }],
    });
    await expect(
      app.execute("runs.reproject-jev", {
        ...input,
        passId: "mismatched-jev-record",
      }),
    ).rejects.toThrow("classification");
    expect(counts()).toEqual(before);
  } finally {
    db.close();
  }
});

it("inherits bank criteria when a question override changes only instructions", async () => {
  const { app, bank, agent } = await setup();
  const settings = jevProfileSettingsSchema.parse({
    checks: {
      answer: {
        criteria: { acceptable: "Accept equivalent totals rounded to cents." },
      },
    },
    questionOverrides: {
      q1: {
        checks: { answer: { instructions: "Use the sales question rules." } },
      },
    },
  });
  await app.execute("jev.profiles.publish", {
    bankId: bank.bankId,
    name: "Override",
    settings,
  });
  const launched = await app.execute("runs.launch", {
    bankRevisionId: bank.id,
    agent,
    jevJudge: { connectionId: "typesafe" },
  });
  await app.waitForIdle();
  const view = await app.execute("runs.get", { runId: launched.run.id });
  const record = await app.execute("jev.get", {
    assessmentId: view.jevAssessments[0]!.id,
  });
  expect(record.criteria.checks.answer.instructions).toBe(
    "Use the sales question rules.",
  );
  expect(record.criteria.checks.answer.criteria.acceptable).toBe(
    "Accept equivalent totals rounded to cents.",
  );
});

it("recovers an explicit unavailable Jev assessment when an answer was sealed before judge admission", async () => {
  const { app, bank, agent, directory, runtime, counts } = await setup();
  const launched = await app.execute("runs.launch", {
    bankRevisionId: bank.id,
    agent,
    jevJudge: { connectionId: "typesafe" },
  });
  await app.waitForIdle();
  const view = await app.execute("runs.get", { runId: launched.run.id });
  const detail = await app.execute("runs.attempt", {
    runId: view.run.id,
    attemptId: view.attempts[0]!.id,
  });
  await app.close();
  const db = new Database(join(directory, "workspace.sqlite"));
  db.insert("run", { ...view.run, id: "interrupted-run" });
  db.insert("result", {
    ...view.results[0]!,
    id: "interrupted-result",
    runId: "interrupted-run",
    attemptIds: ["interrupted-attempt"],
    completedAttemptId: "interrupted-attempt",
  });
  db.insert("attempt", {
    ...detail.attempt,
    id: "interrupted-attempt",
    runId: "interrupted-run",
    resultId: "interrupted-result",
  });
  db.close();
  const restarted = await createApplication({
    dataDirectory: directory,
    runtime,
  });
  cleanups.push(() => restarted.close());
  const recovered = await restarted.execute("runs.get", {
    runId: "interrupted-run",
  });
  expect(recovered.jevAssessments).toHaveLength(1);
  expect(recovered.jevAssessments[0]?.error?.code).toBe("not_evaluated");
  expect(recovered.jevAssessments[0]?.usage).toEqual({
    inputTokens: 0,
    outputTokens: 0,
    costUsd: 0,
  });
  expect(counts().judgeCalls).toBe(1);
});

it("uses only answer confidence for new review decisions even if a legacy classifier returns other checks", async () => {
  const { app, bank, agent, runtime } = await setup();
  const evaluate = runtime.classifier!.evaluate;
  runtime.classifier!.evaluate = async (input) => {
    const result = await evaluate(input);
    result.checks.evidence = {
      choice: "contradicted",
      probabilities: {
        supported: 0.05,
        contradicted: 0.9,
        insufficient_evidence: 0.05,
      },
      confidence: 0.9,
    };
    return result;
  };
  const launched = await app.execute("runs.launch", {
    bankRevisionId: bank.id,
    agent,
    jevJudge: { connectionId: "typesafe" },
  });
  await app.waitForIdle();
  const view = await app.execute("runs.get", { runId: launched.run.id });
  expect(view.jevAssessments[0]?.checks?.answer.choice).toBe("acceptable");
  expect(view.jevAssessments[0]?.checks?.evidence?.choice).toBe("contradicted");
  expect(view.jevAssessments[0]?.reviewRequired).toBe(false);
  expect(view.scoreSets[0]?.assessments[0]?.deterministic.status).toBe(
    "correct",
  );
});

it.each([
  { choice: "acceptable", confidence: 0.9, expected: "correct" },
  { choice: "incorrect", confidence: 0.9, expected: "incorrect" },
  { choice: "acceptable", confidence: 0.6, expected: "correct" },
  { choice: "incorrect", confidence: 0.59, expected: "incorrect" },
  { choice: "acceptable", confidence: 0.2, expected: "correct" },
  { choice: "insufficient_evidence", confidence: 0.9, expected: "unjudged" },
  {
    choice: "acceptable",
    confidence: 0.9,
    threshold: 0.95,
    expected: "correct",
  },
])(
  "projects Jev answer $choice at confidence $confidence independently of other review dimensions ($expected)",
  async ({ choice, confidence, threshold, expected }) => {
    const { app, bank, agent, runtime, counts } = await setup();
    await app.execute("jev.profiles.publish", {
      bankId: bank.bankId,
      name: "Independent answer confidence",
      settings: jevProfileSettingsSchema.parse({
        confidenceThreshold: threshold ?? 0.6,
      }),
    });
    const evaluate = runtime.classifier!.evaluate;
    runtime.classifier!.evaluate = async (input) => {
      const result = await evaluate(input);
      result.checks.answer = {
        choice,
        confidence,
        probabilities: Object.fromEntries(
          ["acceptable", "incorrect", "insufficient_evidence"].map((label) => [
            label,
            label === choice ? 0.9 : 0.05,
          ]),
        ),
      };
      result.checks.evidence = {
        ...result.checks.evidence!,
        choice: "insufficient_evidence",
        confidence: 0.2,
      };
      result.checks.reference = {
        ...result.checks.reference!,
        choice: "suspected_issue",
        confidence: 0.2,
      };
      return result;
    };
    const launched = await app.execute("runs.launch", {
      bankRevisionId: bank.id,
      agent,
      jevJudge: { connectionId: "typesafe" },
    });
    await app.waitForIdle();
    const view = await app.execute("runs.get", { runId: launched.run.id });
    const original = view.assessmentPasses!.find(
      (pass) => pass.source === "jev",
    )!;
    expect(original.coverage).toMatchObject({
      judged: expected === "unjudged" ? 0 : 1,
      correct: expected === "correct" ? 1 : 0,
      incorrect: expected === "incorrect" ? 1 : 0,
      unjudged: expected === "unjudged" ? 1 : 0,
    });
    const assessmentId = view.jevAssessments[0]!.id;
    const recorded = await app.execute("jev.get", { assessmentId });
    expect(recorded.reviewRequired).toBe(
      confidence < (threshold ?? 0.6) || choice === "insufficient_evidence",
    );
    const reassessed = await app.execute("runs.assess", {
      runId: launched.run.id,
      source: "jev",
      name: "Independent answer verdict",
    });
    expect(reassessed.judgments[0]?.status).toBe(expected);
    expect(await app.execute("jev.get", { assessmentId })).toEqual(recorded);
    expect(counts()).toMatchObject({ targetCalls: 1, judgeCalls: 2 });
  },
);

it("persists Jev error provenance without converting it into an incorrect deterministic score", async () => {
  const { app, bank, agent, runtime } = await setup();
  runtime.classifier!.evaluate = async (input) => {
    const request = { state: "fixture" };
    input.onRequest(request);
    throw Object.assign(new Error("Capacity exceeded"), {
      code: "capacity",
      request,
      response: { error: "too long" },
      httpStatus: 422,
    });
  };
  const launched = await app.execute("runs.launch", {
    bankRevisionId: bank.id,
    agent,
    jevJudge: { connectionId: "typesafe" },
  });
  await app.waitForIdle();
  const run = await app.execute("runs.get", { runId: launched.run.id });
  expect(run.jevAssessments[0]?.status).toBe("error");
  expect(run.scoreSets[0]?.assessments[0]?.deterministic.status).toBe(
    "correct",
  );
  const record = await app.execute("jev.get", {
    assessmentId: run.jevAssessments[0]!.id,
  });
  expect(record.response).toEqual({ error: "too long" });
  expect(record.httpStatus).toBe(422);
});

it("keeps full activity and agent instructions local while creating only answer-comparison evidence", async () => {
  const { app, bank, agent, runtime, evidence } = await setup();
  let redactionConnectionIds: string[] | undefined;
  const evaluate = runtime.classifier!.evaluate;
  runtime.classifier!.evaluate = async (input) => {
    redactionConnectionIds = input.redactionConnectionIds;
    return evaluate(input);
  };
  const calibration = await app.execute("evaluators.draft", {
    bankId: bank.bankId,
    name: "Answer rules with local calibration",
    settings: {
      ...(await app.execute("banks.get", { bankId: bank.bankId }))
        .evaluatorRevisions[0]!.settings,
      calibrationExamples: [
        {
          id: "local-only-example",
          questionId: "q1",
          answer: 42,
          expectedStatus: "correct",
          note: "CALIBRATION_MUST_STAY_LOCAL",
        },
      ],
    },
  });
  await app.execute("evaluators.publish", { draftId: calibration.id });
  runtime.execute = async (input) => {
    input.onEvent({
      type: "tool.completed",
      message: "Evidence",
      data: { result: "TOOL_HISTORY_MUST_STAY_LOCAL" },
    });
    return {
      answer: 42,
      text: "FINAL_PROSE_MUST_STAY_LOCAL",
      transcript: [{ tool: "TOOL_TRANSCRIPT_MUST_STAY_LOCAL" }],
    };
  };
  const run = await app.execute("runs.launch", {
    bankRevisionId: bank.id,
    agent: {
      ...agent,
      systemPrompt: "AGENT_PROMPT_MUST_STAY_LOCAL",
      connections: [
        {
          connectionId: "CONNECTION_MUST_STAY_LOCAL",
          provider: "tableau",
          settings: {},
          credentialFields: ["patValue"],
        },
      ],
    },
    jevJudge: { connectionId: "typesafe" },
  });
  await app.waitForIdle();
  expect(
    (await app.execute("runs.get", { runId: run.run.id })).jevAssessments[0]
      ?.status,
  ).toBe("completed");
  expect(Object.keys(evidence[0]!).sort()).toEqual(
    [
      "schemaVersion",
      "runId",
      "resultId",
      "attemptId",
      "repetition",
      "question",
      "expected",
      "finalAnswer",
      "referenceCriteria",
    ].sort(),
  );
  expect(evidence[0]).toMatchObject({
    schemaVersion: 2,
    expected: 42,
    finalAnswer: 42,
  });
  expect(JSON.stringify(evidence[0])).not.toContain("MUST_STAY_LOCAL");
  expect(evidence[0]?.referenceCriteria).not.toHaveProperty(
    "calibrationExamples",
  );
  expect(redactionConnectionIds).toEqual(["CONNECTION_MUST_STAY_LOCAL"]);
  const view = await app.execute("runs.get", { runId: run.run.id });
  const saved = await app.execute("runs.attempt", {
    runId: run.run.id,
    attemptId: view.attempts[0]!.id,
  });
  expect(saved.attempt.output?.transcript).toEqual([
    { tool: "TOOL_TRANSCRIPT_MUST_STAY_LOCAL" },
  ]);
  expect(saved.attempt.output?.text).toBe("FINAL_PROSE_MUST_STAY_LOCAL");
});

it("uses the same answer-only evidence for external answers and legacy profiles", async () => {
  const { app, bank, runtime, evidence, counts } = await setup();
  await app.execute("jev.profiles.publish", {
    bankId: bank.bankId,
    name: "Answer only",
    settings: jevProfileSettingsSchema.parse({ evidenceRequirement: "answer" }),
  });
  runtime.execute = async () => ({
    answer: 42,
    text: "42",
    evidenceScope: "answer-only",
    transcript: [{ misleading: "internal tool" }],
  });
  const launched = await app.execute("runs.launch", {
    bankRevisionId: bank.id,
    target: {
      kind: "external",
      adapterId: "http",
      adapterVersion: 1,
      name: "Endpoint",
      configuration: {},
    },
    jevJudge: { connectionId: "typesafe" },
  });
  await app.waitForIdle();
  const view = await app.execute("runs.get", { runId: launched.run.id });
  expect(evidence[0]).not.toHaveProperty("trace");
  expect(evidence[0]).not.toHaveProperty("publicAgent");
  expect(evidence[0]).not.toHaveProperty("publicTarget");
  const incompatible = await app.execute("jev.profiles.publish", {
    bankId: bank.bankId,
    name: "Internal evidence",
    settings: jevProfileSettingsSchema.parse({
      evidenceRequirement: "internal-activity",
    }),
  });
  const before = counts();
  const preview = await app.execute("jev.preview", {
    runId: launched.run.id,
    attemptId: view.attempts[0]!.id,
    configuration: {
      connectionId: "typesafe",
      profileRevisionId: incompatible.id,
    },
  });
  expect(preview.status).toBe("completed");
  expect(preview.evidence).not.toHaveProperty("trace");
  expect(counts()).toEqual({ ...before, judgeCalls: before.judgeCalls + 1 });
});

it("checks the frozen exclusion for Jev previews before creating a request", async () => {
  const { app, bank, agent, counts } = await setup();
  const draft = await app.execute("evaluators.draft", {
    bankId: bank.bankId,
    name: "Review required",
    settings: {
      questionOverrides: {
        q1: {
          referenceDisposition: "needs_review",
          referenceNote: "Stale key",
        },
      },
    },
  });
  const exclusion = await app.execute("evaluators.publish", {
    draftId: draft.id,
    activate: false,
  });
  const { run } = await app.execute("runs.launch", {
    bankRevisionId: bank.id,
    evaluatorRevisionId: exclusion.id,
    agent,
    jevJudge: { connectionId: "typesafe" },
  });
  await app.waitForIdle();
  const runId = run.id;
  const { attempts } = await app.execute("runs.get", { runId });
  await expect(
    app.execute("jev.preview", { runId, attemptId: attempts[0]!.id }),
  ).rejects.toThrow(/excluded.*Stale key/);
  expect(counts().judgeCalls).toBe(0);
  expect((await app.execute("runs.get", { runId })).jevAssessments).toEqual([]);
});

it("blocks incompatible saved Jev rules on creation and historical retry before admission", async () => {
  const { app, bank, agent, counts, directory } = await setup();
  const { run } = await app.execute("runs.launch", {
    bankRevisionId: bank.id,
    agent,
    jevJudge: { connectionId: "typesafe" },
  });
  await app.waitForIdle();
  const runId = run.id;
  await app.execute("banks.revise", {
    bankId: bank.bankId,
    name: "Dates",
    questions: [{ id: "q1", text: "Date?", expected: "2025-12-31" }],
  });
  const draft = await app.execute("evaluators.draft", {
    bankId: bank.bankId,
    name: "Date rule",
    settings: {
      questionOverrides: { q1: { dateComparison: "calendar_date" } },
    },
  });
  const evaluator = await app.execute("evaluators.publish", {
    draftId: draft.id,
  });
  const original = await app.execute("runs.assessment", {
    runId,
    passId: "original_jev_" + runId,
  });
  const judgment = original.judgments[0]!;
  const historical = measurePass({
    ...original,
    id: "legacy-invalid",
    basis: { ...original.basis, evaluatorRevisionId: evaluator.id },
    configuration: { ...original.configuration, evaluator },
    judgments: [
      {
        resultId: judgment.resultId,
        attemptId: judgment.attemptId,
        status: "error",
        explanation: "Interrupted",
      },
    ],
  });
  const db = new Database(join(directory, "workspace.sqlite"));
  try {
    db.insert("assessmentPass", historical);
  } finally {
    db.close();
  }
  await expect
    .soft(
      app.execute("runs.assess", {
        runId,
        source: "jev",
        name: "Recheck",
        evaluatorRevisionId: evaluator.id,
      }),
    )
    .rejects.toThrow(/Question q1.*date policy/);
  await expect(
    app.execute("runs.retry-assessment", { runId, passId: historical.id }),
  ).rejects.toThrow(/Question q1.*date policy/);
  expect(counts().judgeCalls).toBe(1);
});

it("does not retry a Jev comparison captured by a finding before the original starts", async () => {
  const { app, bank, runtime, agent, counts } = await setup();
  let started!: () => void, release!: () => void;
  const entered = new Promise<void>((resolve) => {
    started = resolve;
  });
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  runtime.judge = async () => {
    started();
    await wait;
    return { verdict: true };
  };
  const { run } = await app.execute<"runs.launch">("runs.launch", {
    bankRevisionId: bank.id,
    agent,
    judge: { enabled: true, agent },
    jevJudge: { connectionId: "typesafe" },
  });
  const runId = run.id;
  await entered;
  let finding;
  try {
    expect(counts().judgeCalls).toBe(0);
    finding = await app.execute<"banks.report-finding">(
      "banks.report-finding",
      {
        bankId: bank.bankId,
        bankRevisionId: bank.id,
        questionId: "q1",
        kind: "reference",
        title: "Check",
        runId,
        passId: "original_jev_" + runId,
      },
    );
  } finally {
    release();
  }
  await app.waitForIdle();
  const ref = { runId, passId: finding.passId! };
  await expect(app.execute("runs.retry-assessment", ref)).rejects.toMatchObject(
    { code: "invalid_state" },
  );
  expect(counts().judgeCalls).toBe(1);
  expect(await app.execute("runs.export-assessment", ref)).toMatchObject({
    retryableJudgments: 0,
    judgments: [{ reason: "pending_original" }],
  });
});
