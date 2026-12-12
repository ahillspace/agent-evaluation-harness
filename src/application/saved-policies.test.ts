import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { EvaluationService } from "./evaluations.js";
import {
  fixtureAgent as agent,
  fixtureRuntime,
} from "../../tests/fixtures/application.js";
import { evaluatorSettingsSchema, type RuntimePort } from "../contracts.js";
import { Database } from "../storage/database.js";
import { createApplication, type Application } from "./application.js";

let app: Application, runtime: RuntimePort, dataDirectory: string;
const open = () => createApplication({ dataDirectory, runtime });
beforeEach(async () => {
  dataDirectory = await mkdtemp(join(tmpdir(), "aeh-saved-policies-"));
  runtime = fixtureRuntime();
  app = await open();
});
afterEach(async () => {
  await app.close();
  await rm(dataDirectory, { recursive: true, force: true });
});
async function seedHistorical(insert: (db: Database) => void) {
  await app.close();
  const db = new Database(join(dataDirectory, "workspace.sqlite"));
  try {
    insert(db);
  } finally {
    db.close();
  }
  app = await open();
}

it("preserves ordering promised at launch even when a corrected key changes ordering metadata", async () => {
  const rows = [{ n: 1 }, { n: 2 }];
  const expected = {
    type: "table",
    columns: [{ name: "n", type: "integer", nullable: false }],
    rows,
    ordered: false,
  };
  const bank = await app.execute<"banks.create">("banks.create", {
    name: "Table",
    questions: [{ id: "q", text: "List values", expected }],
  });
  runtime.execute = async () => ({ answer: rows.toReversed(), text: "Rows" });
  const draft = await app.execute<"evaluators.draft">("evaluators.draft", {
    bankId: bank.bankId,
    name: "Unordered",
    settings: { questionOverrides: { q: { tableOrder: "unordered" } } },
  });
  const evaluator = await app.execute("evaluators.publish", {
    draftId: draft.id,
    activate: false,
  });
  const launch = (evaluatorRevisionId?: string) =>
    app.execute("runs.launch", {
      bankRevisionId: bank.id,
      agent,
      evaluatorRevisionId,
    });
  const { run } = await launch(),
    masked = await launch(evaluator.id);
  await app.waitForIdle();
  const finding = await app.execute("banks.report-finding", {
    bankId: bank.bankId,
    bankRevisionId: bank.id,
    questionId: "q",
    kind: "reference",
    title: "Check ordering",
    runId: run.id,
  });
  await expect(
    app.execute("banks.resolve-finding", {
      findingId: finding.id,
      status: "accepted",
      expected: { ...expected, ordered: true },
    }),
  ).rejects.toMatchObject({ code: "incompatible_basis" });
  expect(
    await app.execute("banks.findings", { bankId: bank.bankId }),
  ).toMatchObject([{ status: "open" }]);
  expect(
    (await app.execute("banks.get", { bankId: bank.bankId })).revisions,
  ).toHaveLength(1);

  const corrected = await app.execute("banks.revise", {
    bankId: bank.bankId,
    name: bank.name,
    questions: [
      { ...bank.questions[0]!, expected: { ...expected, ordered: true } },
    ],
  });
  const basis = {
    runId: run.id,
    bankRevisionId: corrected.id,
    evaluatorRevisionId: run.manifest.evaluator.id,
  };
  await expect(app.execute("runs.rescore", basis)).rejects.toMatchObject({
    code: "incompatible_basis",
  });
  await expect(
    app.execute("evaluators.preview", {
      draftId: draft.id,
      bankRevisionId: corrected.id,
      runIds: [run.id],
    }),
  ).rejects.toMatchObject({ code: "incompatible_basis" });
  for (const source of ["deterministic", "llm", "jev"] as const)
    await expect(
      app.execute("runs.assess", { ...basis, name: "Changed", source }),
    ).rejects.toMatchObject({ code: "incompatible_basis" });
  const accepted = await app.execute("runs.rescore", {
    ...basis,
    runId: masked.run.id,
    evaluatorRevisionId: evaluator.id,
  });
  expect(accepted.assessments[0]?.deterministic.status).toBe("correct");

  const failed = await app.execute("runs.assess", {
    runId: run.id,
    name: "Failed judge",
    source: "llm",
    judge: { enabled: true, agent },
  });
  expect(failed.coverage.errors).toBe(1);
  const ref = { runId: run.id, passId: "older_judge" };
  await seedHistorical((db) =>
    db.insert("assessmentPass", {
      ...failed,
      id: ref.passId,
      configuration: { ...failed.configuration, referenceBank: corrected },
      basis: {
        ...failed.basis,
        bankRevisionId: corrected.id,
        bankRevisionNumber: corrected.number,
      },
    }),
  );
  let calls = 0;
  runtime.judge = async () => {
    calls++;
    return { verdict: true };
  };
  const before = await app.execute("runs.assessment", ref);
  await expect(app.execute("runs.retry-assessment", ref)).rejects.toMatchObject(
    {
      code: "incompatible_basis",
    },
  );
  expect(calls).toBe(0);
  expect(await app.execute("runs.assessment", ref)).toEqual(before);
  const retried = await app.execute("runs.retry-assessment", {
    runId: run.id,
    passId: failed.id,
  });
  expect(retried.coverage.correct).toBe(1);
  expect(calls).toBe(1);
});

it("refuses incompatible saved keys before publication and on historical retry", async () => {
  const bank = await app.execute<"banks.create">("banks.create", {
    name: "Codes",
    questions: [
      {
        id: "code",
        text: "Code?",
        expected: "42",
        answerFormat: { type: "scalar", valueType: "string" },
      },
      { id: "total", text: "Total?", expected: 42 },
    ],
  });
  const draft = await app.execute<"evaluators.draft">("evaluators.draft", {
    bankId: bank.bankId,
    name: "Numeric",
    settings: { mode: "numeric" },
  });
  const evaluator = await app.execute("evaluators.publish", {
    draftId: draft.id,
    activate: false,
  });
  runtime.execute = async () => ({ answer: "42", text: "42" });
  const { run } = await app.execute("runs.launch", {
    bankRevisionId: bank.id,
    agent,
    evaluatorRevisionId: evaluator.id,
  });
  await app.waitForIdle();
  const corrected = await app.execute("banks.revise", {
    bankId: bank.bankId,
    name: bank.name,
    questions: [{ ...bank.questions[0]!, expected: "A42" }, bank.questions[1]!],
  });
  const basis = {
    runId: run.id,
    evaluatorRevisionId: evaluator.id,
    bankRevisionId: corrected.id,
  };
  const invalid = {
    code: "invalid_input",
    message: expect.stringMatching(/code.*numeric reference/i),
  };
  await expect(app.execute("runs.rescore", basis)).rejects.toMatchObject(
    invalid,
  );
  await expect(
    app.execute("runs.assess", {
      ...basis,
      source: "deterministic",
      name: "Invalid",
    }),
  ).rejects.toMatchObject(invalid);
  const view = await app.execute("runs.get", { runId: run.id });
  expect(view.scoreSets).toHaveLength(1);
  expect(view.assessmentPasses).toHaveLength(1);
  const original = await app.execute("runs.rescore", {
    runId: run.id,
    evaluatorRevisionId: evaluator.id,
    publish: false,
  });
  await seedHistorical((db) => {
    const old = db.insert("scoreSet", {
      ...original,
      id: "old",
      published: true,
      referenceBank: corrected,
      assessments: original.assessments.map((a) => ({
        ...a,
        deterministic: {
          status: "error",
          explanation: "Invalid numeric value",
        },
      })),
    });
    db.insert("scoreSet", { ...old, id: "pending", published: false });
    db.insert("scoreSet", {
      ...original,
      id: "partial",
      referenceBank: corrected,
      assessments: original.assessments.filter(
        (a) =>
          a.resultId === view.results.find((r) => r.questionId === "total")!.id,
      ),
    });
  });
  const publish = (scoreSetId: string) =>
    app.execute("runs.publish-score", { runId: run.id, scoreSetId });
  await expect(publish("pending")).rejects.toMatchObject(invalid);
  expect(
    (await app.execute("runs.get", { runId: run.id })).scoreSets.find(
      (s) => s.id === "pending",
    )?.published,
  ).toBe(false);
  expect((await publish("old")).published).toBe(true);
  expect((await publish("partial")).assessments).toHaveLength(1);
  const ref = { runId: run.id, passId: "scores_old" };
  const before = await app.execute("runs.assessment", ref);
  await expect(app.execute("runs.retry-assessment", ref)).rejects.toMatchObject(
    invalid,
  );
  expect(await app.execute("runs.assessment", ref)).toEqual(before);

  runtime.execute = async ({ question }) => {
    if (question.id === "code") throw new Error("No answer");
    return { answer: 42, text: "42" };
  };
  const partial = await app.execute("runs.launch", {
    bankRevisionId: bank.id,
    agent,
    questionIds: ["total", "code"],
  });
  await app.waitForIdle();
  const saved = await app.execute("runs.assess", {
    ...basis,
    runId: partial.run.id,
    source: "deterministic",
    name: "Answered only",
  });
  expect(saved.coverage).toMatchObject({ correct: 1, unjudged: 1 });
});

const target = {
  kind: "external" as const,
  adapterId: "http",
  adapterVersion: 1,
  name: "Endpoint",
  configuration: {},
};
const questions = [
  { id: "a", text: "Total?", expected: 42 },
  { id: "b", text: "Other?", expected: 42 },
];
const custom = {
  mode: "custom" as const,
  code: "return { verdict: input.answer === input.expected }",
};
const exclusion = {
  referenceDisposition: "needs_review" as const,
  referenceNote: "Disputed key",
};

it("checks a hidden custom default when it applies to older saved answers", async () => {
  const bank = await app.execute<"banks.create">("banks.create", {
    name: "Counts",
    questions,
  });
  const { run } = await app.execute("runs.launch", {
    bankRevisionId: bank.id,
    agent,
  });
  await app.waitForIdle();
  runtime.execute = async () => ({
    answer: 42,
    text: "42",
    evidenceScope: "answer-only",
  });
  const limited = await app.execute("runs.launch", {
    bankRevisionId: bank.id,
    agent,
  });
  await app.waitForIdle();
  const runId = run.id;
  await app.execute("banks.revise", {
    bankId: bank.bankId,
    name: bank.name,
    questions: [bank.questions[0]!],
  });
  const draft = await app.execute<"evaluators.draft">("evaluators.draft", {
    bankId: bank.bankId,
    name: "Exact for a",
    settings: {
      mode: "custom",
      code: "return { verdict: input.answer === };",
      questionOverrides: { a: { mode: "exact" } },
    },
  });
  const evaluator = await app.execute("evaluators.publish", {
    draftId: draft.id,
  });
  const basis = { runId, evaluatorRevisionId: evaluator.id };
  const syntax = {
    code: "invalid_input",
    message: expect.stringMatching(/question b.*syntax/i),
  };
  await expect(
    app.execute("evaluators.preview", { draftId: draft.id, runIds: [runId] }),
  ).rejects.toMatchObject(syntax);
  await expect(app.execute("runs.rescore", basis)).rejects.toMatchObject(
    syntax,
  );
  await expect(
    app.execute("runs.assess", {
      ...basis,
      name: "Old answers",
      source: "deterministic",
    }),
  ).rejects.toMatchObject(syntax);
  const view = await app.execute("runs.get", { runId });
  expect(view.scoreSets).toHaveLength(1);
  expect(view.assessmentPasses).toHaveLength(1);
  const limitedScore = await app.execute("runs.rescore", {
    ...basis,
    runId: limited.run.id,
  });
  expect(limitedScore.assessments.map((a) => a.deterministic.status)).toEqual([
    "correct",
    "unavailable",
  ]);
  const original = await app.execute("runs.rescore", {
    runId,
    evaluatorRevisionId: run.manifest.evaluator.id,
    publish: false,
  });
  const failedId = view.results.find((r) => r.questionId === "b")!.id;
  await seedHistorical((db) => {
    const legacy = db.insert("scoreSet", {
      ...original,
      id: "legacy",
      published: true,
      evaluator,
      assessments: original.assessments.map((a) =>
        a.resultId === failedId
          ? {
              ...a,
              deterministic: { status: "error", explanation: "SyntaxError" },
            }
          : a,
      ),
    });
    db.insert("scoreSet", { ...legacy, id: "preview", published: false });
  });
  const ref = { runId, passId: "scores_legacy" };
  const before = await app.execute("runs.assessment", ref);
  await expect(app.execute("runs.retry-assessment", ref)).rejects.toMatchObject(
    syntax,
  );
  await expect(
    app.execute("runs.publish-score", { runId, scoreSetId: "preview" }),
  ).rejects.toMatchObject(syntax);
  expect(await app.execute("runs.assessment", ref)).toEqual(before);
  expect(
    (await app.execute("runs.publish-score", { runId, scoreSetId: "legacy" }))
      .published,
  ).toBe(true);
});

it("honors exclusions before evidence checks in preview, score sets and external launch", async () => {
  runtime.execute = async () => ({
    answer: 42,
    text: "42",
    evidenceScope: "answer-only",
  });
  const bank = await app.execute<"banks.create">("banks.create", {
    name: "Counts",
    questions,
  });
  const { run } = await app.execute("runs.launch", {
    bankRevisionId: bank.id,
    target,
  });
  await app.waitForIdle();
  const draft = await app.execute<"evaluators.draft">("evaluators.draft", {
    bankId: bank.bankId,
    name: "Excluded",
    settings: {
      questionOverrides: { a: { ...custom, ...exclusion, code: "return }" } },
    },
  });
  const preview = await app.execute("evaluators.preview", {
    draftId: draft.id,
    runIds: [run.id],
  });
  const excluded = {
    status: "unscorable",
    explanation: exclusion.referenceNote,
  };
  expect(preview.runs[0]?.rows[0]?.after).toMatchObject(excluded);
  const revision = await app.execute("evaluators.publish", {
    draftId: draft.id,
    activate: true,
  });
  const basis = { runId: run.id, evaluatorRevisionId: revision.id };
  const score = await app.execute("runs.rescore", { ...basis, publish: false });
  expect(score.assessments[0]?.deterministic).toMatchObject(excluded);
  await app.execute("runs.publish-score", {
    runId: run.id,
    scoreSetId: score.id,
  });
  const published = await app.execute("runs.assessment", {
    runId: run.id,
    passId: "scores_" + score.id,
  });
  const named = await app.execute("runs.assess", {
    ...basis,
    source: "deterministic",
    name: "Named",
  });
  for (const pass of [published, named])
    expect(pass.coverage).toMatchObject({ judged: 1, excluded: 1, correct: 1 });
  const next = await app.execute("runs.launch", {
    bankRevisionId: bank.id,
    target,
  });
  await app.waitForIdle();
  const result = await app.execute("runs.get", { runId: next.run.id });
  expect(
    result.scoreSets[0]?.assessments.map((a) => a.deterministic.status),
  ).toEqual(["unscorable", "correct"]);
});

it("admits excluded custom checks on external targets while checking eligible slots", async () => {
  const bank = await app.execute<"banks.create">("banks.create", {
    name: "Counts",
    questions,
    evaluator: {
      ...custom,
      ...exclusion,
      questionOverrides: { b: { referenceDisposition: "usable" } },
    },
  });
  await expect(
    app.execute("runs.launch", {
      bankRevisionId: bank.id,
      target,
      questionIds: ["a"],
    }),
  ).resolves.toBeDefined();
  await app.waitForIdle();
  await expect(
    app.execute("runs.launch", { bankRevisionId: bank.id, target }),
  ).rejects.toMatchObject({ code: "unsupported_evidence" });
});

it("checks the frozen judge against current target capabilities only for new retries", async () => {
  const bank = await app.execute<"banks.create">("banks.create", {
    name: "Counts",
    questions,
  });
  let calls = 0;
  runtime.execute = async () => {
    calls++;
    throw new Error("Target failed");
  };
  const { run } = await app.execute("runs.launch", {
    bankRevisionId: bank.id,
    agent,
    judge: { enabled: true, agent, evidenceRequirement: "unspecified" },
    questionIds: ["a"],
  });
  await app.waitForIdle();
  const retry = (idempotencyKey: string) =>
    app.execute("runs.retry-failed", {
      runId: run.id,
      idempotencyKey,
      acknowledgeDuplicateWork: true,
    });
  const first = await retry("first");
  await app.waitForIdle();
  const resolve = runtime.resolveTarget.bind(runtime);
  runtime.resolveTarget = async (target) => {
    const resolved = await resolve(target);
    return {
      ...resolved,
      capabilities: { ...resolved.capabilities, observation: "answer-only" },
    };
  };
  expect((await retry("first")).run.id).toBe(first.run.id);
  await expect(retry("second")).rejects.toMatchObject({
    code: "unsupported_evidence",
    message: expect.stringMatching(/LLM judge/),
  });
  await app.waitForIdle();
  expect(calls).toBe(2);
});

it("refuses to calibrate or launch activity-dependent custom checks and marks old ones unavailable", async () => {
  const bank = await app.execute<"banks.create">("banks.create", {
    name: "Counts",
    questions,
    evaluator: custom,
  });
  const activity = {
    ...custom,
    evidenceRequirement: "internal-activity" as const,
  };
  const draft = await app.execute<"evaluators.draft">("evaluators.draft", {
    bankId: bank.bankId,
    name: "Trace",
    settings: {
      questionOverrides: { a: activity },
      calibrationExamples: [
        { id: "check", questionId: "a", answer: 42, expectedStatus: "correct" },
      ],
    },
  });
  const unsupported = {
    code: "unsupported_evidence",
    message: expect.stringMatching(/custom.*activity/i),
  };
  await expect(
    app.execute("evaluators.calibrate", { draftId: draft.id }),
  ).rejects.toMatchObject(unsupported);
  runtime.execute = async () => ({
    answer: 42,
    text: "42",
    evidenceScope: "internal-activity",
    transcript: [{ tool: "recorded-step" }],
  });
  const { run } = await app.execute("runs.launch", {
    bankRevisionId: bank.id,
    agent,
  });
  await app.waitForIdle();
  const legacy = {
    ...run.manifest.evaluator,
    id: "old",
    number: 2,
    settings: evaluatorSettingsSchema.parse(draft.settings),
  };
  await seedHistorical((db) => db.insert("evaluator", legacy));
  await expect(
    app.execute("runs.launch", {
      bankRevisionId: bank.id,
      agent,
      evaluatorRevisionId: legacy.id,
    }),
  ).rejects.toMatchObject(unsupported);
  const basis = { runId: run.id, evaluatorRevisionId: legacy.id };
  const score = await app.execute<"runs.rescore">("runs.rescore", basis);
  expect(score.assessments.map((a) => a.deterministic.status)).toEqual([
    "unavailable",
    "correct",
  ]);
  const pass = await app.execute("runs.assess", {
    ...basis,
    source: "deterministic",
    name: "Legacy",
  });
  expect(pass.judgments[0]).toMatchObject({
    status: "unjudged",
    reason: "unsupported_evidence",
  });
  expect(pass.retryableJudgments).toBe(0);
  expect(
    (await app.execute("runs.get", { runId: run.id })).scoreSets[0]
      ?.assessments[0]?.deterministic.status,
  ).toBe("correct");
});

it("rejects corrected Exact references outside the managed submission format", async () => {
  const expected = { type: "numeric", value_type: "integer", value: 42 };
  const bank = await app.execute<"banks.create">("banks.create", {
    name: "Count",
    questions: [{ id: "q", text: "Count?", expected }],
  });
  const draft = await app.execute<"evaluators.draft">("evaluators.draft", {
    bankId: bank.bankId,
    name: "Exact",
    settings: { mode: "exact", evidenceRequirement: "answer" },
  });
  const evaluator = await app.execute("evaluators.publish", {
    draftId: draft.id,
  });
  const { run } = await app.execute("runs.launch", {
    bankRevisionId: bank.id,
    agent,
  });
  await app.waitForIdle();
  runtime.execute = async () => ({
    answer: "42.0",
    text: "42.0",
    evidenceScope: "answer-only",
  });
  const external = await app.execute("runs.launch", {
    bankRevisionId: bank.id,
    target,
  });
  await app.waitForIdle();
  const corrected = await app.execute<"banks.revise">("banks.revise", {
    bankId: bank.bankId,
    name: bank.name,
    questions: [
      { ...bank.questions[0]!, expected: { ...expected, value: "42.0" } },
    ],
  });
  const basis = {
    runId: run.id,
    bankRevisionId: corrected.id,
    evaluatorRevisionId: evaluator.id,
  };
  const invalid = {
    code: "invalid_input",
    message: expect.stringMatching(
      /reference spelling.*managed answer format/i,
    ),
  };
  await expect(
    app.execute("runs.launch", { bankRevisionId: corrected.id, agent }),
  ).rejects.toMatchObject(invalid);
  await expect(app.execute("runs.rescore", basis)).rejects.toMatchObject(
    invalid,
  );
  await expect(
    app.execute("runs.assess", {
      ...basis,
      source: "deterministic",
      name: "Invalid",
    }),
  ).rejects.toMatchObject(invalid);
  await expect(
    app.execute("evaluators.preview", {
      runIds: [run.id],
      draftId: draft.id,
      bankRevisionId: corrected.id,
    }),
  ).rejects.toMatchObject(invalid);
  const saved = await app.execute("runs.get", { runId: run.id });
  expect(saved.scoreSets).toHaveLength(1);
  expect(saved.assessmentPasses).toHaveLength(1);
  const allowed = await app.execute("runs.rescore", {
    ...basis,
    runId: external.run.id,
  });
  expect(allowed.assessments[0]?.deterministic.status).toBe("correct");
});

it("defaults saved scoring to the frozen evaluator when a reused question ID is later excluded", async () => {
  const questions = [
    { id: "correct", text: "Count?", expected: 1 },
    { id: "reused", text: "Total?", expected: 2 },
  ];
  const bank = await app.execute<"banks.create">("banks.create", {
    name: "Orders",
    questions,
  });
  runtime.execute = async () => ({ answer: 1, text: "1" });
  const { run } = await app.execute("runs.launch", {
    bankRevisionId: bank.id,
    agent,
  });
  await app.waitForIdle();
  const revised = await app.execute<"banks.revise">("banks.revise", {
    bankId: bank.bankId,
    name: bank.name,
    questions: questions.map((q) =>
      q.id === "reused" ? { ...q, text: "Shipping?" } : q,
    ),
  });
  const finding = await app.execute<"banks.report-finding">(
    "banks.report-finding",
    {
      bankId: bank.bankId,
      bankRevisionId: revised.id,
      questionId: "reused",
      kind: "reference",
      title: "Shipping unavailable",
    },
  );
  const { evaluator } = await app.execute<"banks.resolve-finding">(
    "banks.resolve-finding",
    {
      findingId: finding.id,
      status: "accepted",
      exclude: true,
    },
  );
  const input = { runId: run.id, source: "deterministic" as const };
  await expect(
    app.execute("runs.assess", { ...input, name: "Default" }),
  ).resolves.toMatchObject({
    basis: { evaluatorRevisionId: run.manifest.evaluator.id },
    coverage: { eligible: 2 },
    accuracy: 0.5,
  });
  await expect(
    app.execute("runs.assess", {
      ...input,
      name: "Explicit",
      evaluatorRevisionId: evaluator!.id,
    }),
  ).resolves.toMatchObject({
    coverage: { eligible: 1 },
    accuracy: 1,
  });
});

it.each([
  ["auto", "plain"],
  ["numeric", "plain"],
  ["auto", "typed"],
  ["numeric", "typed"],
] as const)(
  "keeps historical %s grades for %s numbers stable when previewing a tolerance edit",
  async (mode, shape) => {
    const expected = shape === "typed" ? { type: "numeric", value: 42 } : 42;
    const typedAuto = shape === "typed" && mode === "auto";
    const bank = await app.execute("banks.create", {
      name: "Numbers",
      questions: [
        { id: "exact", text: "Value?", expected },
        { id: "near", text: "Value?", expected },
      ],
      evaluator: { mode },
    });
    runtime.execute = async ({ question }) => ({
      answer: question.id === "exact" ? 42 : 42.1,
      text: "Value",
    });
    // Capture the prior release's verdicts at launch, then preview using the current evaluator.
    const legacy = vi
      .spyOn(EvaluationService.prototype, "assess")
      .mockImplementation(async (_run, result, attempt) => ({
        resultId: result.id,
        attemptId: attempt.id,
        deterministic:
          result.questionId === "exact"
            ? {
                status: "correct",
                explanation: typedAuto
                  ? "The numeric value matches the frozen decimal tolerances."
                  : "Answer matches the expected numeric value.",
              }
            : {
                status: "incorrect",
                explanation: typedAuto
                  ? "The numeric value differs beyond the frozen tolerances or is invalid."
                  : "Answer does not match the expected numeric value.",
                details: { reason: "value_mismatch", path: "" },
              },
      }));
    let runId: string;
    try {
      const { run } = await app.execute("runs.launch", {
        bankRevisionId: bank.id,
        agent,
      });
      runId = run.id;
      await app.waitForIdle();
    } finally {
      legacy.mockRestore();
    }
    await app.close();
    app = await open();
    const preview = async (
      settings: { absoluteTolerance?: number; decimalPlaces?: number } = {},
    ) => {
      const draft = await app.execute("evaluators.draft", {
        name: "Check",
        bankId: bank.bankId,
        settings: { mode, ...settings },
      });
      const response = await app.execute("evaluators.preview", {
        draftId: draft.id,
        runIds: [runId],
      });
      return response.runs[0]!;
    };
    const unchanged = await preview();
    expect(unchanged.rows).toHaveLength(2);
    expect(unchanged.changes).toHaveLength(0);
    const rounded = await preview({ decimalPlaces: 2 });
    expect(rounded.changes).toHaveLength(2);
    for (const { before, after } of rounded.changes) {
      expect(after.status).toBe(before?.status);
      expect(after.explanation).toContain("rounding to 2 decimal places");
    }
    const revised = await preview({ absoluteTolerance: 0.2 });
    expect(
      revised.rows.filter((row) => row.changed).map((row) => row.questionId),
    ).toEqual(["near"]);
    expect(revised.changes).toMatchObject([
      { before: { status: "incorrect" }, after: { status: "correct" } },
    ]);
  },
);
