import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it } from "vitest";
import { targetFixture } from "../../tests/fixtures/runtime-targets.js";
import type { AgentConfig, BankRevision, RuntimePort } from "../contracts.js";
import { createApplication, type Application } from "./application.js";

const agent: AgentConfig = {
  harness: "codex",
  model: "fixture",
  systemPrompt: "Answer.",
  settings: {},
  tools: [],
  connections: [],
};
const unused = async () => {
  throw new Error("Unexpected runtime call");
};
const runtime: RuntimePort = {
  ...targetFixture,
  resolveAgent: async (value) => value,
  recover: async () => ({ recovered: [], errors: [] }),
  close: async () => {},
  execute: async () => ({ answer: 1, text: "1" }),
  discover: unused,
  listConnections: unused,
  saveConnection: unused,
  deleteConnection: unused,
  testConnection: unused,
  judge: unused,
  researcher: unused,
};

let app: Application;
let dataDirectory: string;
let bank: BankRevision;
const open = () => createApplication({ dataDirectory, runtime });
const detail = () => app.execute("banks.get", { bankId: bank.bankId });
const findings = () => app.execute("banks.findings", { bankId: bank.bankId });
const report = (
  questionId = "q1",
  evidence: {
    runId?: string;
    passId?: string;
    resultId?: string;
    attemptId?: string;
    bankRevisionId?: string;
  } = {},
) =>
  app.execute("banks.report-finding", {
    bankId: bank.bankId,
    bankRevisionId: bank.id,
    questionId,
    kind: "reference",
    title: "Check value",
    ...evidence,
  });
const exclude = (findingId: string, note = "") =>
  app.execute("banks.resolve-finding", {
    findingId,
    status: "accepted",
    exclude: true,
    note,
  });
const revise = (questions: BankRevision["questions"]) =>
  app.execute("banks.revise", {
    bankId: bank.bankId,
    name: bank.name,
    questions,
  });
const launch = async (
  bankRevisionId: string,
  questionIds = ["q1"],
  repetitions = 1,
) => {
  const { run } = await app.execute("runs.launch", {
    bankRevisionId,
    agent,
    questionIds,
    repetitions,
  });
  await app.waitForIdle();
  return app.execute("runs.get", { runId: run.id });
};

beforeEach(async () => {
  dataDirectory = await mkdtemp(join(tmpdir(), "aeh-findings-"));
  app = await open();
  bank = await app.execute("banks.create", {
    name: "Bank",
    questions: [
      {
        id: "q1",
        text: "One?",
        expected: 1,
        answerFormat: { type: "scalar", valueType: "integer", nullable: false },
      },
      { id: "q2", text: "Two?", expected: 2 },
      { id: "q3", text: "Calibration", expected: 1 },
    ],
    evaluator: {
      calibrationExamples: [
        { id: "case", questionId: "q3", answer: 1, expectedStatus: "correct" },
      ],
    },
  });
});
afterEach(async () => {
  await app.close();
  await rm(dataDirectory, { recursive: true, force: true });
});

it("distinguishes a missing explicit result from a result for another question", async () => {
  const { run, results } = await launch(bank.id, ["q1", "q2"]);
  const runId = run.id;
  await expect(
    report("q1", { runId, resultId: results[1]!.id }),
  ).rejects.toMatchObject({ code: "invalid_input" });
  await expect(
    report("q1", { runId, resultId: "absent" }),
  ).rejects.toMatchObject({ code: "not_found" });
  expect(await findings()).toEqual([]);
});

it("binds evidence to an actual result and the run or selected pass reference", async () => {
  const view = await launch(bank.id);
  const runId = view.run.id;
  const resultId = view.results[0]!.id;
  const passId = view.assessmentPasses![0]!.id;
  await expect(report("q2", { runId, passId })).rejects.toMatchObject({
    code: "invalid_input",
  });
  expect((await report("q1", { runId })).resultId).toBe(resultId);
  const repeated = await launch(bank.id, ["q1"], 2);
  await expect(report("q1", { runId: repeated.run.id })).rejects.toMatchObject({
    code: "invalid_input",
  });
  const revised = await revise(
    bank.questions.map((q) => (q.id === "q1" ? { ...q, expected: 3 } : q)),
  );
  const link = { runId, resultId, bankRevisionId: revised.id };
  await expect(report("q1", link)).rejects.toMatchObject({
    code: "invalid_input",
  });
  await expect(report("q1", { ...link, passId })).rejects.toMatchObject({
    code: "invalid_input",
  });
  const pass = await app.execute("runs.assess", {
    runId,
    name: "Revised",
    source: "deterministic",
    bankRevisionId: revised.id,
  });
  expect(await report("q1", { ...link, passId: pass.id })).toMatchObject({
    ...link,
    passId: pass.id,
  });
});

it("pins omitted scores to the original reference, including older findings", async () => {
  const view = await launch(bank.id, ["q1", "q2"]);
  const repeated = await launch(bank.id, ["q2"], 2);
  const runId = view.run.id;
  const originalId = view.assessmentPasses![0]!.id;
  const finding = await report("q2", { runId });
  expect(finding.passId).toBe(originalId);
  const revised = await revise(
    bank.questions.map((q) => (q.id === "q2" ? { ...q, expected: 1 } : q)),
  );
  const corrected = await app.execute("runs.assess", {
    runId,
    source: "deterministic",
    name: "Corrected",
    bankRevisionId: revised.id,
  });
  await app.execute("runs.select-assessment", { runId, passId: corrected.id });
  const { finding: resolved } = await app.execute("banks.resolve-finding", {
    findingId: finding.id,
    status: "accepted",
    note: "Reviewed",
  });
  const legacy = { ...resolved, passId: undefined, resultId: undefined };
  const records = [
    { ...legacy, id: "legacy", resultId: finding.resultId },
    { ...legacy, id: "unique" },
    {
      ...legacy,
      id: "corrected",
      passId: corrected.id,
      bankRevisionId: revised.id,
    },
    { ...legacy, id: "mismatch", bankRevisionId: revised.id },
    { ...legacy, id: "ambiguous", runId: repeated.run.id },
    { ...legacy, id: "missing", questionId: "q3" },
    { ...legacy, id: "missing-explicit", resultId: "absent" },
  ];
  await app.close();
  const db = new DatabaseSync(join(dataDirectory, "workspace.sqlite"));
  try {
    const insert = db.prepare(
      "INSERT INTO records(kind,id,value) VALUES('bankFinding',?,?)",
    );
    for (const record of records) insert.run(record.id, JSON.stringify(record));
  } finally {
    db.close();
  }
  app = await open();
  const listed = await findings();
  const resultId = view.results.find((r) => r.questionId === "q2")!.id;
  expect(listed.slice(0, 4)).toMatchObject([
    { id: finding.id, passId: originalId, resultId },
    { id: "legacy", passId: originalId, resultId },
    { id: "unique", passId: originalId, resultId },
    { id: "corrected", passId: corrected.id, resultId },
  ]);
  expect(listed.slice(4)).toEqual(records.slice(3));
  expect(
    (await app.execute("runs.get", { runId })).selectedAssessmentPassId,
  ).toBe(corrected.id);
});

it("accepts only attempts belonging to the finding's run and result", async () => {
  const view = await launch(bank.id, ["q1"], 2);
  const [first, second] = view.results;
  const attemptId = first!.attemptIds[0]!;
  const runId = view.run.id;
  const source = { runId, resultId: first!.id, attemptId };
  expect(await report("q1", source)).toMatchObject(source);
  await expect(
    report("q1", { ...source, resultId: second!.id }),
  ).rejects.toMatchObject({ code: "invalid_input" });
  const other = await launch(bank.id);
  await expect(
    report("q1", { runId: other.run.id, attemptId }),
  ).rejects.toMatchObject({ code: "invalid_input" });
  await expect(report("q1", { attemptId })).rejects.toMatchObject({
    code: "invalid_input",
  });
  expect(await findings()).toHaveLength(1);
  const db = new DatabaseSync(join(dataDirectory, "workspace.sqlite"));
  try {
    expect(() =>
      db
        .prepare(
          "UPDATE records SET value=json_remove(value,'$.attemptId') WHERE kind='bankFinding'",
        )
        .run(),
    ).toThrow(/immutable/);
  } finally {
    db.close();
  }
});

it("rolls back a newly derived format and still allows a rescorable correction", async () => {
  const view = await launch(bank.id, ["q2"]);
  const runId = view.run.id;
  const { id: findingId } = await report("q2", { runId });
  const input = { findingId, status: "accepted" as const };
  await expect(
    app.execute("banks.resolve-finding", {
      ...input,
      expected: { type: "numeric", value: 1 },
    }),
  ).rejects.toThrow(/answer format/i);
  expect((await findings())[0]?.status).toBe("open");
  expect((await detail()).revisions).toHaveLength(1);
  const { bankRevision } = await app.execute("banks.resolve-finding", {
    ...input,
    expected: 1,
  });
  const revised = await app.execute("runs.assess", {
    runId,
    source: "deterministic",
    name: "Corrected",
    bankRevisionId: bankRevision!.id,
  });
  expect(revised.judgments[0]?.status).toBe("correct");
});

it("keeps the authored format and unrelated edits when correcting a value", async () => {
  const issue = await report();
  await revise(
    bank.questions.map((q) => (q.id === "q2" ? { ...q, text: "New text" } : q)),
  );
  const input = { findingId: issue.id, status: "accepted" as const };
  await expect(
    app.execute("banks.resolve-finding", { ...input, expected: "wrong shape" }),
  ).rejects.toThrow();
  const { bankRevision, finding } = await app.execute("banks.resolve-finding", {
    ...input,
    expected: 4,
  });
  expect(bankRevision?.questions[1]?.text).toBe("New text");
  expect(finding.resolution?.bankRevisionId).toBe(bankRevision?.id);
  const run = await launch(bankRevision!.id);
  expect(run.run.manifest.questions[0]).toMatchObject({
    ...bank.questions[0],
    expected: 4,
  });
  expect((await detail()).revisions[0]?.questions[0]?.expected).toBe(1);
});

it("requires review of intervening reference changes and refuses a reused question ID", async () => {
  const a = await report(),
    b = await report();
  const first = await revise(
    bank.questions.map((q) => (q.id === "q1" ? { ...q, expected: 4 } : q)),
  );
  const input = { findingId: a.id, status: "accepted" as const, expected: 3 };
  await expect(
    app.execute("banks.resolve-finding", input),
  ).rejects.toMatchObject({ code: "conflict" });
  await expect(exclude(b.id)).rejects.toMatchObject({ code: "conflict" });
  await app.execute("banks.resolve-finding", {
    ...input,
    reviewedBankRevisionId: first.id,
  });
  await expect(
    app.execute("banks.resolve-finding", {
      ...input,
      findingId: b.id,
      reviewedBankRevisionId: first.id,
    }),
  ).rejects.toMatchObject({ code: "conflict" });
  const changed = await revise(
    bank.questions.map((q) =>
      q.id === "q1" ? { ...q, text: "Different?" } : q,
    ),
  );
  await expect(
    app.execute("banks.resolve-finding", {
      ...input,
      findingId: b.id,
      reviewedBankRevisionId: changed.id,
    }),
  ).rejects.toMatchObject({ code: "conflict" });
  await expect(exclude(b.id)).rejects.toMatchObject({ code: "conflict" });
});

it("cannot replace a dismissal during exclusion calibration", async () => {
  const { id } = await report();
  const pending = exclude(id);
  await app.execute("banks.resolve-finding", {
    findingId: id,
    status: "dismissed",
    reviewer: "Alice",
  });
  await expect(pending).rejects.toMatchObject({ code: "invalid_state" });
  expect((await findings())[0]).toMatchObject({
    status: "dismissed",
    resolution: { reviewer: "Alice" },
  });
  expect((await detail()).evaluatorRevisions).toHaveLength(1);
  expect((await detail()).evaluatorDrafts).toEqual([]);
});

it("detects competing exclusions and keeps their published lineage without creating drafts", async () => {
  const a = await report(),
    b = await report("q2");
  const results = await Promise.allSettled([
    exclude(a.id, "   "),
    exclude(b.id),
  ]);
  expect(results.map((r) => r.status).sort()).toEqual([
    "fulfilled",
    "rejected",
  ]);
  const records = await findings();
  const pending = records.find((f) => f.status === "open")!;
  await exclude(pending.id, "   ");
  const next = await launch(bank.id, ["q1", "q2"]);
  expect(next.assessmentPasses![0]?.coverage).toMatchObject({
    eligible: 0,
    excluded: 2,
  });
  await app.close();
  app = await open();
  const history = await detail();
  expect(history.evaluatorDrafts).toEqual([]);
  expect(history.evaluatorRevisions).toHaveLength(3);
  for (const finding of await findings()) {
    const evaluator = history.evaluatorRevisions.find(
      (e) => e.id === finding.resolution?.evaluatorRevisionId,
    );
    expect(
      evaluator?.settings.questionOverrides[finding.questionId]?.referenceNote,
    ).toBe("Check value");
  }
});

it("keeps failed calibrations and invalid exclusion reasons out of the catalog", async () => {
  const a = await report("q3"),
    b = await report();
  await expect(exclude(a.id)).rejects.toMatchObject({
    code: "calibration_failed",
  });
  await expect(exclude(b.id, "x".repeat(5001))).rejects.toThrow();
  expect((await detail()).evaluatorDrafts).toEqual([]);
  expect((await detail()).evaluatorRevisions).toHaveLength(1);
  expect((await findings()).map((f) => f.status)).toEqual(["open", "open"]);
});

it("rolls back reference and evaluator publication when the decision write fails", async () => {
  const { id } = await report();
  await app.close();
  const db = new DatabaseSync(join(dataDirectory, "workspace.sqlite"));
  try {
    db.exec(
      "CREATE TRIGGER fail_resolution BEFORE UPDATE ON records WHEN OLD.kind='bankFinding' BEGIN SELECT RAISE(ABORT,'decision write failed'); END;",
    );
  } finally {
    db.close();
  }
  app = await open();
  await expect(
    app.execute("banks.resolve-finding", {
      findingId: id,
      status: "accepted",
      expected: 7,
    }),
  ).rejects.toThrow("decision write failed");
  await expect(exclude(id)).rejects.toThrow("decision write failed");
  await app.close();
  app = await open();
  const history = await detail();
  expect(history.revisions).toHaveLength(1);
  expect(history.evaluatorRevisions).toHaveLength(1);
  expect(history.evaluatorDrafts).toEqual([]);
  expect((await findings())[0]?.status).toBe("open");
});

it("publishes effective exclusions for a question named __proto__ across restart", async () => {
  const questionId = "__proto__";
  bank = await revise([
    ...bank.questions,
    { id: questionId, text: "Value?", expected: 1, tags: [] },
  ]);
  const original = await launch(bank.id, [questionId]);
  const { finding, evaluator } = await exclude(
    (await report(questionId)).id,
    "Review the value",
  );
  expect(finding.status).toBe("accepted");
  await app.close();
  app = await open();
  const view = await launch(bank.id, [questionId]);
  expect(view.run.manifest.evaluator.id).toBe(evaluator?.id);
  expect(view.scoreSets[0]?.assessments[0]?.deterministic).toMatchObject({
    status: "unscorable",
    explanation: "Review the value",
  });
  expect(view.assessmentPasses![0]?.coverage).toMatchObject({
    eligible: 0,
    excluded: 1,
  });
  const previous = await app.execute("runs.get", { runId: original.run.id });
  expect(previous.scoreSets[0]?.assessments[0]?.deterministic.status).toBe(
    "correct",
  );
});

it("keeps aliases and rounding rules for a column named __proto__ on publication", async () => {
  const column = "__proto__";
  bank = await revise([
    ...bank.questions,
    {
      id: "table",
      text: "Amount?",
      tags: [],
      expected: {
        type: "table",
        columns: [{ name: column, type: "decimal" }],
        rows: [{ [column]: 1.22 }],
      },
    },
  ]);
  const draft = await app.execute<"evaluators.draft">("evaluators.draft", {
    bankId: bank.bankId,
    name: "Tenths",
    settings: {
      questionOverrides: {
        table: {
          columnRules: { [column]: { decimalPlaces: 1 } },
          columnAliases: { [column]: ["amount"] },
        },
      },
      calibrationExamples: [
        {
          id: "same",
          questionId: "table",
          answer: [{ amount: 1.23 }],
          expectedStatus: "correct",
        },
        {
          id: "different",
          questionId: "table",
          answer: [{ amount: 1.32 }],
          expectedStatus: "incorrect",
        },
      ],
    },
  });
  const published = await app.execute("evaluators.publish", {
    draftId: draft.id,
  });
  const revision = (await detail()).evaluatorRevisions.find(
    (e) => e.id === published.id,
  )!;
  expect(revision.calibration?.passed).toBe(2);
  expect(
    revision.settings.questionOverrides.table?.columnRules?.[column]
      ?.decimalPlaces,
  ).toBe(1);
  expect(
    revision.settings.questionOverrides.table?.columnAliases?.[column],
  ).toEqual(["amount"]);
});

it.each([true, false])(
  "preserves a concurrent exclusion when publishing a draft with activate=%s",
  async (activate) => {
    const finding = await report();
    const draft = await app.execute<"evaluators.draft">("evaluators.draft", {
      bankId: bank.bankId,
      name: "Concurrent draft",
      settings: {
        calibrationExamples: [1, 2].map((index) => ({
          id: String(index),
          questionId: "q3",
          answer: 1,
          expectedStatus: "correct" as const,
        })),
      },
    });
    const [decision, publication] = await Promise.allSettled([
      exclude(finding.id),
      app.execute("evaluators.publish", { draftId: draft.id, activate }),
    ]);
    expect(decision.status).toBe("fulfilled");
    const view = await launch(bank.id);
    expect(view.assessmentPasses![0]?.coverage.excluded).toBe(1);
    expect(publication).toMatchObject(
      activate
        ? { status: "rejected", reason: { code: "conflict" } }
        : { status: "fulfilled" },
    );
    expect((await detail()).evaluatorRevisions).toHaveLength(activate ? 2 : 3);
  },
);
