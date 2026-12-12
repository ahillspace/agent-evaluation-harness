import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import {
  fixtureAgent as agent,
  fixtureRuntime,
} from "../../tests/fixtures/application.js";
import type { BankRevision, RuntimePort } from "../contracts.js";
import { Database } from "../storage/database.js";
import { AssessmentSelector } from "../web/assessment-controls.js";
import { BankEvaluator } from "../web/bank-evaluator.js";
import { EvaluationService } from "./evaluations.js";
import { measurePass } from "./assessment-passes.js";
import { createApplication, type Application } from "./application.js";

let app: Application,
  runtime: RuntimePort,
  bank: BankRevision,
  directory: string;
const original = {
  id: "a",
  text: "Total?",
  expected: "43",
  answerFormat: { type: "scalar", valueType: "integer" },
  evaluationGuidance: "Report dollars.",
} as const;
const open = () => createApplication({ runtime, dataDirectory: directory });
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "aeh-rescore-"));
  runtime = fixtureRuntime();
  app = await open();
  bank = await app.execute<"banks.create">("banks.create", {
    name: "Bank",
    questions: [original, { id: "b", text: "Other?", expected: 42 }],
  });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await app.close();
  await rm(directory, { recursive: true, force: true });
});
async function launch(questionIds = ["a"]) {
  const { run } = await app.execute("runs.launch", {
    bankRevisionId: bank.id,
    agent,
    questionIds,
  });
  await app.waitForIdle();
  return { runId: run.id, evaluatorRevisionId: run.manifest.evaluator.id };
}
const revise = (changes: Partial<BankRevision["questions"][number]>) =>
  app.execute("banks.revise", {
    bankId: bank.bankId,
    name: bank.name,
    questions: [{ ...bank.questions[0]!, ...changes }],
  });

it.each([
  { evaluationGuidance: "Report cents." },
  {
    answerFormat: {
      type: "scalar",
      valueType: "string",
      nullable: true,
    } as const,
  },
])(
  "rejects incompatible public grading inputs %# before any assessment",
  async (change) => {
    const basis = await launch();
    const bankRevisionId = (await revise(change)).id;
    const draft = await app.execute("evaluators.draft", {
      bankId: bank.bankId,
      name: "Draft",
      settings: {},
    });
    await expect(
      app.execute("evaluators.preview", {
        runIds: [basis.runId],
        draftId: draft.id,
        bankRevisionId,
      }),
    ).rejects.toMatchObject({ code: "incompatible_basis" });
    await expect(
      app.execute("runs.rescore", { ...basis, bankRevisionId }),
    ).rejects.toMatchObject({ code: "incompatible_basis" });
    for (const source of ["deterministic", "llm", "jev"] as const)
      await expect(
        app.execute("runs.assess", {
          ...basis,
          bankRevisionId,
          name: "Corrected",
          source,
        }),
      ).rejects.toMatchObject({ code: "incompatible_basis" });
  },
);
it("keeps the original selection stable, labels duplicate choices and compares the selected reference", async () => {
  const basis = await launch(),
    other = await launch();
  const runId = basis.runId;
  const before = await app.execute("runs.get", { runId });
  const changed = await revise({ expected: "42" });
  await app.execute("runs.rescore", { ...basis, bankRevisionId: bank.id });
  const scores = await app.execute("runs.rescore", {
    ...basis,
    bankRevisionId: changed.id,
    publish: false,
  });
  await app.execute("runs.publish-score", { runId, scoreSetId: scores.id });
  for (let i = 0; i < 2; i++) {
    const row = (await app.execute("runs.list", {})).runs.find(
      (r) => r.id === runId,
    )!;
    expect(row.selectedAssessmentPassId).toBe(before.selectedAssessmentPassId);
    expect(row.accuracy).toBe(0);
    const markup = renderToStaticMarkup(
      <AssessmentSelector
        runId={runId}
        passes={row.assessmentPasses!}
        onSaved={() => {}}
      />,
    );
    expect(markup).toContain("reference revision 1");
    expect(markup).toContain("reference revision 2");
  }
  await app.execute("runs.select-assessment", {
    runId,
    passId: "scores_" + scores.id,
  });
  for (const extra of [
    {},
    { evaluatorRevisionId: basis.evaluatorRevisionId },
  ]) {
    const result = await app.execute("runs.compare", {
      runIds: [runId, other.runId],
      ...extra,
    });
    expect(result.comparable).toBe(false);
    expect(result.rows[0]).toMatchObject({
      accuracy: 1,
      bankRevisionId: changed.id,
    });
  }
});
it("detects historical grading differences even when the answer and evaluator match", async () => {
  const first = await launch(),
    second = await launch();
  const revision = await revise({ evaluationGuidance: "Report cents." });
  const scores = await app.execute("runs.rescore", {
    ...first,
    publish: false,
  });
  await app.close();
  const db = new Database(join(directory, "workspace.sqlite"));
  try {
    // Older releases accepted a reference with different public guidance.
    db.insert("scoreSet", {
      ...scores,
      id: "historical",
      published: true,
      referenceBank: revision,
    });
  } finally {
    db.close();
  }
  app = await open();
  await app.execute("runs.select-assessment", {
    runId: first.runId,
    passId: "scores_historical",
  });
  for (const extra of [
    {},
    { evaluatorRevisionId: first.evaluatorRevisionId },
  ]) {
    const comparison = await app.execute("runs.compare", {
      runIds: [first.runId, second.runId],
      ...extra,
    });
    expect(comparison.comparable).toBe(false);
    expect(comparison.rows[0]?.questionDigest).not.toBe(
      comparison.rows[1]?.questionDigest,
    );
  }
});
it("keeps finding evidence and published scores fixed at the captured attempts after restart", async () => {
  let release!: () => void, entered!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  const blocked = new Promise<void>((resolve) => {
    entered = resolve;
  });
  runtime.execute = async ({ repetition }) => {
    if (repetition === 2) {
      entered();
      await wait;
    }
    return { answer: 42, text: "42" };
  };
  const { run } = await app.execute("runs.launch", {
    bankRevisionId: bank.id,
    agent,
    questionIds: ["a"],
    repetitions: 2,
    limits: { concurrency: 1 },
  });
  const runId = run.id;
  await blocked;
  try {
    const view = await app.execute("runs.get", { runId });
    const report = () =>
      app.execute("banks.report-finding", {
        runId,
        bankId: bank.bankId,
        bankRevisionId: bank.id,
        questionId: "a",
        kind: "reference",
        title: "Check",
        resultId: view.results[0]!.id,
        passId: view.selectedAssessmentPassId,
      });
    const first = await report(),
      second = await report();
    const score = await app.execute("runs.rescore", {
      runId,
      evaluatorRevisionId: run.manifest.evaluator.id,
    });
    release();
    await app.waitForIdle();
    await app.close();
    app = await open();
    const pass = await app.execute("runs.assessment", {
      runId,
      passId: "scores_" + score.id,
    });
    expect(pass.coverage).toMatchObject({ answered: 1, judged: 1 });
    expect(pass.judgments[1]).not.toHaveProperty("attemptId");
    expect(pass.retryableJudgments).toBe(0);
    expect(first.passId).toBe(second.passId);
    expect(
      (await app.execute("runs.assessment", { runId, passId: first.passId! }))
        .coverage.answered,
    ).toBe(1);
    const result = await app.execute("runs.get", { runId });
    expect(result.assessmentPasses).toHaveLength(2);
    expect(result.selectedAssessmentPassId).toBe(view.selectedAssessmentPassId);
  } finally {
    release();
  }
});
it("keeps the authored exclusion on named and published judgments", async () => {
  const { runId } = await launch();
  const referenceNote = "The source is disputed.";
  const draft = await app.execute("evaluators.draft", {
    bankId: bank.bankId,
    name: "Exclusion",
    settings: {
      questionOverrides: {
        a: { referenceDisposition: "needs_review", referenceNote },
      },
    },
  });
  const evaluatorRevisionId = (
    await app.execute("evaluators.publish", { draftId: draft.id })
  ).id;
  const score = await app.execute("runs.rescore", {
    runId,
    evaluatorRevisionId,
  });
  const named = await app.execute("runs.assess", {
    runId,
    evaluatorRevisionId,
    name: "Named",
    source: "deterministic",
  });
  const published = await app.execute("runs.assessment", {
    runId,
    passId: "scores_" + score.id,
  });
  for (const pass of [named, published])
    expect(pass.judgments[0]).toMatchObject({
      status: "excluded",
      explanation: referenceNote,
    });
});
it("compares a retry only on the actual slots, including the explicit evaluator path", async () => {
  const execute = runtime.execute;
  runtime.execute = async (input) => {
    if (input.question.id === "a") throw new Error("Fixture failure");
    return execute(input);
  };
  const source = await launch(["a", "b"]);
  runtime.execute = execute;
  const retry = await app.execute("runs.retry-failed", {
    runId: source.runId,
    idempotencyKey: "retry-question",
    acknowledgeDuplicateWork: true,
  });
  await app.waitForIdle();
  const single = await launch();
  for (const extra of [
    {},
    { evaluatorRevisionId: single.evaluatorRevisionId },
  ]) {
    const comparison = await app.execute("runs.compare", {
      runIds: [retry.run.id, single.runId],
      ...extra,
    });
    expect(comparison.warnings).toEqual([]);
    expect(comparison.rows[0]?.questionDigest).toBe(
      comparison.rows[1]?.questionDigest,
    );
  }
  expect(retry.run.manifest.questions).toHaveLength(2);
  await app.execute("runs.rescore", {
    ...single,
    runId: retry.run.id,
    bankRevisionId: (await revise({ expected: "42" })).id,
  });
});
it("avoids full attempt reads while building passes and raw score reads after materialization", async () => {
  const basis = await launch();
  await app.execute("runs.rescore", basis);
  const get = vi.spyOn(Database.prototype, "get"),
    list = vi.spyOn(Database.prototype, "list");
  await app.execute("runs.list", {});
  expect(get.mock.calls.filter(([kind]) => kind === "attempt")).toEqual([]);
  get.mockClear();
  list.mockClear();
  await app.execute("runs.list", {});
  await app.execute("runs.observe", { runId: basis.runId });
  expect(
    [...get.mock.calls, ...list.mock.calls].filter(
      ([kind]) => kind === "scoreSet",
    ),
  ).toEqual([]);
});

it("compares repeated results without rescanning all original judgments per row", async () => {
  const repetitions = 12;
  const { run } = await app.execute("runs.launch", {
    bankRevisionId: bank.id,
    agent,
    repetitions,
  });
  await app.waitForIdle();
  const draft = await app.execute<"evaluators.draft">("evaluators.draft", {
    bankId: bank.bankId,
    name: "Tolerance",
    settings: {
      questionOverrides: { a: { mode: "numeric", absoluteTolerance: 1 } },
    },
  });
  // Count reads on real stored records rather than relying on machine timing.
  const readOriginal = EvaluationService.prototype.original;
  let reads = 0;
  vi.spyOn(EvaluationService.prototype, "original").mockImplementation(
    function (this: EvaluationService, input) {
      const score = readOriginal.call(this, input);
      score.assessments = score.assessments.toReversed().map((item) => ({
        ...item,
        get resultId() {
          reads++;
          return item.resultId;
        },
      }));
      return score;
    },
  );
  const preview = await app.execute("evaluators.preview", {
    runIds: [run.id],
    draftId: draft.id,
  });
  const { rows, changes } = preview.runs[0]!;
  expect(rows).toHaveLength(2 * repetitions);
  expect(rows.filter((row) => row.changed)).toHaveLength(repetitions);
  expect(changes).toEqual(
    rows
      .filter((row) => row.questionId === "a")
      .map(({ resultId, before, after }) => ({ resultId, before, after })),
  );
  for (const change of changes) {
    expect(change.before?.status).toBe("incorrect");
    expect(change.after.status).toBe("correct");
  }
  expect(reads).toBeLessThanOrEqual(4 * rows.length);
});

it("counts only represented repetitions when comparing a retry with its source", async () => {
  const execute = runtime.execute;
  runtime.execute = async (input) => {
    if (input.repetition === 2)
      throw Object.assign(new Error("Fixture failure"), { code: "timeout" });
    return execute(input);
  };
  const { run } = await app.execute("runs.launch", {
    bankRevisionId: bank.id,
    agent,
    repetitions: 3,
  });
  await app.waitForIdle();
  runtime.execute = execute;
  const retry = await app.execute("runs.retry-failed", {
    runId: run.id,
    idempotencyKey: "retry",
    acknowledgeDuplicateWork: true,
  });
  await app.waitForIdle();
  expect(retry.results.map((result) => result.repetition)).toEqual([2, 2]);
  expect(retry.run.manifest.repetitions).toBe(3);
  for (const evaluatorRevisionId of [undefined, run.manifest.evaluator.id]) {
    const comparison = await app.execute("runs.compare", {
      runIds: [run.id, retry.run.id],
      evaluatorRevisionId,
    });
    expect(comparison.rows.map((row) => row.repetitions)).toEqual([3, 1]);
    expect(comparison.comparable).toBe(false);
  }
});

it("reopens the last evaluator edit after a restart even when save times tie", async () => {
  const { bankId } = bank;
  const save = (name: string, draftId?: string) =>
    app.execute<"evaluators.draft">("evaluators.draft", {
      bankId,
      name,
      draftId,
      settings: {},
    });
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const first = await save("First");
    const second = await save("Second");
    const previous = await save("Previous", second.id);
    const latest = await save("Latest", first.id);
    expect(latest.updatedAt).toBe(previous.updatedAt);
  } finally {
    vi.useRealTimers();
  }
  await app.close();
  app = await open();
  const detail = await app.execute("banks.get", { bankId });
  const html = renderToStaticMarkup(
    <BankEvaluator
      workspace={{ ...detail, runs: [], totalRuns: 0 }}
      refresh={() => {}}
    />,
  );
  expect(html).toMatch(
    /aria-label="Evaluator revision name"[^>]+value="Latest"/,
  );
  expect(html).toContain("Previous");
});

it.each(["incorrect", "error"] as const)(
  "limits an older published rescore to its captured %s judgment",
  async (status) => {
    const basis = await launch(["a", "b"]);
    const { runId } = basis;
    const other = await launch(["a", "b"]);
    const score = await app.execute<"runs.rescore">("runs.rescore", basis);
    const original = await app.execute("runs.assessment", {
      runId,
      passId: "scores_" + score.id,
    });
    const ref = { runId, passId: "scores_partial" };
    // An earlier writer filled the second slot from the completed Run even
    // though the saved rescore only captured the first answer.
    const legacy = measurePass({
      ...original,
      id: ref.passId,
      judgments: [
        { ...original.judgments[0]!, status },
        {
          ...original.judgments[1]!,
          status: "unjudged",
          explanation: "Assessment pending.",
        },
      ],
    });
    await app.close();
    const db = new Database(join(directory, "workspace.sqlite"));
    try {
      const first = score.assessments[0]!;
      db.insert("scoreSet", {
        ...score,
        id: "partial",
        assessments: [
          { ...first, deterministic: { ...first.deterministic, status } },
        ],
      });
      db.insert("assessmentPass", legacy);
    } finally {
      db.close();
    }
    app = await open();
    await app.execute("runs.select-assessment", ref);
    const expected = {
      coverage: { answered: 1 },
      retryableJudgments: status === "error" ? 1 : 0,
    };
    const listed = await app.execute("runs.list", {});
    expect(
      listed.runs
        .find((r) => r.id === runId)
        ?.assessmentPasses?.find((p) => p.id === ref.passId),
    ).toMatchObject(expected);
    const comparison = await app.execute("runs.compare", {
      runIds: [runId, other.runId],
    });
    expect(comparison.rows[0]?.assessmentPass).toMatchObject(expected);
    for (const pass of [
      (await app.execute("runs.observe", { runId })).assessmentPasses!.find(
        (p) => p.id === ref.passId,
      )!,
      await app.execute("runs.assessment", ref),
      await app.execute("runs.export-assessment", ref),
    ]) {
      expect(pass).toMatchObject(expected);
      expect(pass.judgments[1]).not.toHaveProperty("attemptId");
      expect(pass.judgments[1]).not.toHaveProperty("evidenceHash");
    }
    if (status === "error") {
      const retry = await app.execute<"runs.retry-assessment">(
        "runs.retry-assessment",
        ref,
      );
      expect(retry.coverage).toMatchObject({ answered: 1, judged: 1 });
    } else
      await expect(
        app.execute("runs.retry-assessment", ref),
      ).rejects.toMatchObject({ code: "invalid_state" });
    const fresh = await app.execute("runs.assess", {
      runId,
      name: "Later",
      source: "deterministic",
    });
    expect(fresh.coverage.answered).toBe(2);
  },
);
