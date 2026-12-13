import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { expect, it, onTestFinished, vi } from "vitest";
import {
  fixtureAgent as agent,
  fixtureRuntime,
} from "../../tests/fixtures/application.js";
import { createApplication } from "./application.js";
import { Database } from "../storage/database.js";
import { EvaluationService } from "./evaluations.js";
import { measurePass } from "./assessment-passes.js";

const reference = "unselected-reference-" + "x".repeat(10000);
const response = "custom-response-" + "x".repeat(10000);
const explanation = "judge-explanation-" + "x".repeat(10000);

async function setup() {
  const dataDirectory = await mkdtemp(join(tmpdir(), "aeh-reads-"));
  const runtime = fixtureRuntime({
    judge: async () => ({ verdict: true, custom: response, explanation }),
  });
  const app = await createApplication({ dataDirectory, runtime });
  onTestFinished(async () => {
    vi.restoreAllMocks();
    await app.close();
    await rm(dataDirectory, { recursive: true, force: true });
  });
  const bank = await app.execute("banks.create", {
    name: "Counts",
    questions: [
      { id: "q", text: "Count?", expected: 42 },
      { id: "other", text: "Other?", expected: reference },
    ],
  });
  const launch = async (repetitions = 1, judge = false) =>
    (
      await app.execute("runs.launch", {
        agent,
        bankRevisionId: bank.id,
        questionIds: ["q"],
        repetitions,
        ...(judge ? { judge: { enabled: true, agent } } : {}),
      })
    ).run;
  return { app, launch, runtime, dataDirectory, bank };
}

function trackDecodes() {
  const spy = vi.spyOn(JSON, "parse");
  return (marker: string) => {
    const hits = spy.mock.calls.filter(([raw]) => raw.includes(marker)).length;
    spy.mockRestore();
    return hits;
  };
}

it("keeps full bank reads independent of repetition count during admission", async () => {
  const { app, launch } = await setup();
  async function execute(count: number) {
    const reads = trackDecodes();
    await launch(count);
    await app.waitForIdle();
    return reads(reference);
  }
  expect(await execute(7)).toBe(await execute(1));
});

it("reads live intent without parsing the frozen manifest in SQLite", async () => {
  const { app, launch, dataDirectory } = await setup();
  const { id } = await launch();
  await app.waitForIdle();
  const db = new Database(join(dataDirectory, "workspace.sqlite"));
  try {
    const prepare = vi.spyOn(DatabaseSync.prototype, "prepare");
    expect(db.runIntent(id)).toBe("run");
    const sql = prepare.mock.calls[0]![0];
    const connection = prepare.mock.contexts[0] as DatabaseSync;
    prepare.mockRestore();
    db.update("run", { ...db.require("run", id), intent: "halt" });
    expect(db.runIntent(id)).toBe("halt");
    expect(() => db.runIntent("missing")).toThrow(/not found/);
    // Check the actual query program without a machine-dependent timing limit.
    const plan = connection.prepare("EXPLAIN " + sql).all(id);
    expect(plan.some((op) => String(op.p4).includes("json_extract"))).toBe(
      false,
    );
  } finally {
    db.close();
  }
});

it("keeps settled coverage on the summary path when an execution failed", async () => {
  const { app, launch, runtime } = await setup();
  vi.spyOn(runtime, "execute")
    .mockResolvedValueOnce({ answer: 42, text: "42" })
    .mockRejectedValueOnce(new Error("Failed execution"));
  const { id: runId } = await launch(2);
  await app.waitForIdle();
  await app.execute("runs.get", { runId });
  const reads = trackDecodes();
  const page = await app.execute("runs.list", {});
  const workspace = await app.execute("workspace.get", {});
  expect(page.runs).toEqual(workspace.runs);
  expect(page.runs[0]).toMatchObject({ graded: 1, accuracy: 1 });
  expect(reads('"judgments":[')).toBe(0);
});

async function launchWithJev() {
  const { app, bank, runtime } = await setup();
  runtime.classifier = {
    resolveConnection: async (connectionId) => ({
      connectionId,
      provider: "typesafe",
      credentialFields: ["apiKey"],
      settings: {},
    }),
    evaluate: async ({ configuration, onRequest }) => {
      const request = { question: "Count?" };
      onRequest(request);
      return {
        request,
        response: { choice: "insufficient_evidence" },
        model: configuration.model,
        checks: {
          answer: {
            choice: "insufficient_evidence",
            confidence: 1,
            probabilities: { insufficient_evidence: 1 },
          },
        },
      };
    },
  };
  await app.execute("jev.profiles.publish", {
    bankId: bank.bankId,
    name: "Jev",
    settings: {},
  });
  const { run } = await app.execute("runs.launch", {
    agent,
    bankRevisionId: bank.id,
    questionIds: ["q"],
    judge: { enabled: true, agent },
    jevJudge: { connectionId: "fixture" },
  });
  await app.waitForIdle();
  return { app, runId: run.id, passId: "original_jev_" + run.id };
}

it("keeps originals in source order before saved scores when Jev is selected first", async () => {
  const { app, runId, passId } = await launchWithJev();
  const saved = [];
  for (const name of ["Z score", "A score"]) {
    const pass = await app.execute("runs.assess", {
      runId,
      source: "deterministic",
      name,
    });
    saved.push(pass.id);
  }
  const reads = trackDecodes();
  await app.execute("runs.select-assessment", { runId, passId });
  expect(reads(response)).toBe(0);
  for (const view of [
    (await app.execute("runs.list", {})).runs[0]!,
    (await app.execute("workspace.get", {})).runs[0]!,
    await app.execute("runs.get", { runId }),
    await app.execute("runs.observe", { runId }),
  ]) {
    expect(view.selectedAssessmentPassId).toBe(passId);
    expect(view.assessmentPasses?.map((pass) => pass.id)).toEqual([
      "original_deterministic_" + runId,
      "original_llm_" + runId,
      passId,
      ...saved,
    ]);
  }
});

it("uses settled Jev coverage when the classifier abstained", async () => {
  const { app, runId, passId } = await launchWithJev();
  await app.execute("runs.get", { runId });
  await app.execute("runs.select-assessment", { runId, passId });
  const reads = trackDecodes();
  const page = await app.execute("runs.list", {});
  const workspace = await app.execute("workspace.get", {});
  expect(page.runs).toEqual(workspace.runs);
  expect(
    page.runs[0]?.assessmentPasses?.find((p) => p.id === passId),
  ).toMatchObject({
    coverage: { answered: 1, unjudged: 1, errors: 0 },
    retryableJudgments: 0,
  });
  expect(reads('"judgments":[')).toBe(0);
});

it("loads finding judgments only to correct legacy retry counts", async () => {
  const { app, bank, runtime, launch, dataDirectory } = await setup();
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  const judge = vi.spyOn(runtime, "judge").mockImplementation(async () => {
    await wait;
    return { verdict: true };
  });
  const { id: runId } = await launch(1, true);
  let passId: string;
  try {
    await vi.waitFor(() => expect(judge).toHaveBeenCalledOnce());
    const finding = await app.execute("banks.report-finding", {
      runId,
      passId: "original_llm_" + runId,
      bankId: bank.bankId,
      bankRevisionId: bank.id,
      questionId: "q",
      kind: "reference",
      title: "Check",
    });
    passId = finding.passId!;
  } finally {
    release();
  }
  await app.waitForIdle();
  await app.execute("runs.get", { runId });
  const current = await app.execute("runs.export-assessment", {
    runId,
    passId,
  });
  const legacy = measurePass({
    ...current,
    id: "finding_snapshot_legacy",
    judgments: current.judgments.map(({ reason: _reason, ...j }) => j),
  });
  expect(legacy.retryableJudgments).toBe(1);
  const db = new Database(join(dataDirectory, "workspace.sqlite"));
  try {
    db.insert("assessmentPass", legacy);
  } finally {
    db.close();
  }
  for (const snapshot of [current, legacy]) {
    await app.execute("runs.select-assessment", { runId, passId: snapshot.id });
    const reads = trackDecodes();
    const page = await app.execute("runs.list", {});
    const workspace = await app.execute("workspace.get", {});
    const decodes = reads('"judgments":[');
    expect(page.runs).toEqual(workspace.runs);
    expect(
      page.runs[0]?.assessmentPasses?.find((p) => p.id === snapshot.id),
    ).toMatchObject({
      retryableJudgments: 0,
      retryUnavailableReason: current.retryUnavailableReason,
      coverage: current.coverage,
    });
    if (snapshot === current) expect.soft(decodes).toBe(0);
  }
});

it("keeps excluded original judge evidence in derived passes", async () => {
  const { app, launch, dataDirectory } = await setup();
  const { id: runId } = await launch(2, true);
  await app.waitForIdle();
  const template = await app.execute("runs.assess", {
    runId,
    source: "llm",
    name: "Template",
    judge: { enabled: true, agent },
  });
  const first = template.judgments[0]!;
  const second = template.judgments[1]!;
  const passId = "original_llm_" + runId;
  // Older originals kept the judge evidence only in the underlying assessment.
  const db = new Database(join(dataDirectory, "workspace.sqlite"));
  try {
    db.insert(
      "assessmentPass",
      measurePass({
        ...template,
        id: passId,
        basis: {
          ...template.basis,
          eligibleResultIds: [second.resultId],
          excludedResultIds: [first.resultId],
        },
        judgments: [
          {
            resultId: first.resultId,
            attemptId: first.attemptId,
            status: "excluded",
            explanation: "Excluded.",
          },
          {
            resultId: second.resultId,
            attemptId: second.attemptId,
            status: "error",
            explanation: "Judge failed.",
          },
        ],
      }),
    );
  } finally {
    db.close();
  }
  const parent = await app.execute("runs.export-assessment", { runId, passId });
  expect(parent.judgments[0]?.request).toBeDefined();
  expect(parent.judgments[0]?.response).toMatchObject({ verdict: true });
  const reviewed = await app.execute("runs.review-assessment", {
    runId,
    parentPassId: passId,
    name: "Review",
    overrides: [{ resultId: second.resultId, verdict: null, note: "Checked." }],
  });
  const retried = await app.execute("runs.retry-assessment", { runId, passId });
  for (const child of [reviewed, retried]) {
    const saved = await app.execute("runs.export-assessment", {
      runId,
      passId: child.id,
    });
    expect(saved.judgments[0]).toEqual(parent.judgments[0]);
  }
});

it("lists materialized scores and bank counts without loading reference rows or judgment explanations", async () => {
  const { app, launch } = await setup();
  const { id: runId } = await launch();
  await app.waitForIdle();
  const saved = await app.execute("runs.assess", {
    runId,
    source: "llm",
    name: "LLM",
    judge: { enabled: true, agent },
  });
  await app.execute("runs.get", { runId });
  for (const marker of [reference, explanation]) {
    const reads = trackDecodes();
    const workspace = await app.execute("workspace.get", {});
    const page = await app.execute("runs.list", {});
    expect.soft(reads(marker)).toBe(0);
    expect(workspace.banks[0]).toMatchObject({
      questionCount: 2,
      latestRevisionNumber: 1,
    });
    expect(page.runs).toEqual(workspace.runs);
    expect(page.runs[0]).toMatchObject({
      selectedAssessmentPassId: saved.id,
      graded: 1,
      accuracy: 1,
    });
    expect(
      page.runs[0]?.assessmentPasses?.find((p) => p.id === saved.id),
    ).toMatchObject({
      basis: { bankRevisionNumber: 1 },
      coverage: saved.coverage,
    });
  }
});

it.each([false, true])(
  "compares live and finished original grades without decoding judge responses (explicit evaluator = %s)",
  async (explicit) => {
    const { app, launch, runtime } = await setup();
    const first = await launch(2, true);
    await app.waitForIdle();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const execute = vi
      .spyOn(runtime, "execute")
      .mockResolvedValueOnce({ answer: 42, text: "42" })
      .mockImplementationOnce(async () => {
        await gate;
        return { answer: 42, text: "42" };
      });
    const { id: runId } = await launch(2, true);
    async function compare() {
      const reads = trackDecodes();
      const result = await app.execute("runs.compare", {
        runIds: [first.id, runId],
        ...(explicit
          ? { evaluatorRevisionId: first.manifest.evaluator.id }
          : {}),
      });
      expect.soft(reads(response)).toBe(0);
      return result;
    }
    try {
      await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(2));
      const live = await compare();
      expect(live.rows[1]).toMatchObject({
        status: "running",
        graded: explicit ? 0 : 1,
        accuracy: explicit ? null : 1,
      });
      expect(live.warnings).toContainEqual(
        expect.stringMatching(explicit ? /not been scored/ : /missing answers/),
      );
    } finally {
      release();
    }
    await app.waitForIdle();
    const finished = await compare();
    expect(finished.comparable).toBe(true);
    expect(finished.rows[1]).toMatchObject({
      graded: 2,
      accuracy: 1,
      scoreSetId: "original_" + runId,
    });
    expect(await compare()).toEqual(finished);
    const detail = await app.execute("runs.export-assessment", {
      runId,
      passId: "original_llm_" + runId,
    });
    expect(detail.judgments[0]?.response).toMatchObject({
      custom: response,
      explanation,
    });
  },
);

it("seals complete deterministic details from an older partial score and its recovered grades", async () => {
  const { app, launch, dataDirectory } = await setup();
  const control = await launch(2, true);
  await app.waitForIdle();
  // Simulate a writer that published only the first grade before recovery.
  const seal = vi
    .spyOn(EvaluationService.prototype, "sealOriginal")
    .mockImplementationOnce(() => {});
  const { id: runId, manifest, createdAt } = await launch(2, true);
  await app.waitForIdle();
  seal.mockRestore();
  const details = JSON.parse("[".repeat(1010) + "42" + "]".repeat(1010));
  const db = new Database(join(dataDirectory, "workspace.sqlite"));
  try {
    const [first] = db.list("assessment", { runId });
    db.insert("scoreSet", {
      id: "original_" + runId,
      runId,
      evaluator: manifest.evaluator,
      createdAt,
      kind: "original",
      published: true,
      assessments: [
        {
          ...first!,
          deterministic: { status: "incorrect", explanation, details },
        },
      ],
    });
  } finally {
    db.close();
  }
  const reads = trackDecodes();
  const result = await app.execute("runs.compare", {
    runIds: [runId, control.id],
    evaluatorRevisionId: manifest.evaluator.id,
  });
  expect(reads(response)).toBe(0);
  expect(result.rows[0]).toMatchObject({ graded: 2, accuracy: 0.5 });
  const pass = await app.execute("runs.export-assessment", {
    runId,
    passId: "original_deterministic_" + runId,
  });
  expect(pass.judgments[0]?.explanation).toBe(explanation);
  expect(JSON.stringify(pass.judgments[0]?.details)).toBe(
    JSON.stringify(details),
  );
  expect(pass.judgments[1]?.status).toBe("correct");
});

it("decodes the parent once for review and leaves unrelated raw evidence out of a first comparison", async () => {
  const { app, launch } = await setup();
  const { id: runId, manifest } = await launch(),
    other = await launch();
  await app.waitForIdle();
  const saved = await app.execute("runs.assess", {
    runId,
    source: "llm",
    name: "LLM",
    judge: { enabled: true, agent },
  });
  const selecting = trackDecodes();
  await app.execute("runs.select-assessment", { runId, passId: saved.id });
  expect.soft(selecting(response)).toBe(0);
  const reviewing = trackDecodes();
  const reviewed = await app.execute("runs.review-assessment", {
    runId,
    parentPassId: saved.id,
    name: "Review",
    overrides: [
      {
        resultId: saved.judgments[0]!.resultId,
        verdict: null,
        note: "Checked.",
      },
    ],
  });
  expect.soft(reviewing(response)).toBe(1);
  expect(reviewed.judgments[0]?.response).toEqual(saved.judgments[0]?.response);
  const selected = trackDecodes();
  await app.execute("runs.compare", { runIds: [runId, other.id] });
  expect(selected(response)).toBe(0);
  const evaluatorRevisionId = manifest.evaluator.id;
  const score = await app.execute("runs.rescore", {
    runId,
    evaluatorRevisionId,
    publish: true,
  });
  const comparing = trackDecodes();
  const compared = await app.execute("runs.compare", {
    runIds: [runId, other.id],
    evaluatorRevisionId,
  });
  expect(comparing(response)).toBe(0);
  expect(compared.rows[0]).toMatchObject({ scoreSetId: score.id, accuracy: 1 });
});

it("does not read the whole pass for every judgment in usage summaries", async () => {
  const { dataDirectory, app, launch } = await setup();
  const { id: runId } = await launch(3);
  await app.waitForIdle();
  await app.execute("runs.assess", {
    runId,
    source: "llm",
    name: "Judge",
    judge: { enabled: true, agent },
  });
  const db = new Database(join(dataDirectory, "workspace.sqlite"));
  try {
    const prepare = vi.spyOn(DatabaseSync.prototype, "prepare");
    expect(db.passJudgeUsage(runId)).toHaveLength(3);
    const sql = prepare.mock.calls[0]![0];
    const connection = prepare.mock.contexts[0] as DatabaseSync;
    prepare.mockRestore();
    // Inspect the json_each loop directly so slow machines do not change the result.
    const plan = connection.prepare("EXPLAIN " + sql).all(runId);
    const start = plan.findIndex((op) => op.opcode === "VFilter");
    const end = plan.findIndex((op) => op.opcode === "VNext");
    expect(end).toBeGreaterThan(start);
    const input = plan
      .slice(0, start)
      .findLast(
        (op) => op.opcode === "Column" && op.p3 === Number(plan[start]!.p3) + 2,
      );
    expect(input).toBeDefined();
    expect(
      plan
        .slice(start, end)
        .some(
          (op) =>
            op.opcode === "Column" &&
            op.p1 === input!.p1 &&
            op.p2 === input!.p2,
        ),
    ).toBe(false);
  } finally {
    db.close();
  }
});

it("checks research spending without parsing attempt transcripts in SQLite", async () => {
  const { app, launch, runtime, dataDirectory } = await setup();
  const usage = { inputTokens: 1, outputTokens: 2, costUsd: 0.1 };
  vi.spyOn(runtime, "execute").mockResolvedValue({
    answer: 42,
    text: "done",
    usage,
    transcript: [response],
  });
  const { id } = await launch();
  await app.waitForIdle();
  const db = new Database(join(dataDirectory, "workspace.sqlite"));
  try {
    const prepare = vi.spyOn(DatabaseSync.prototype, "prepare");
    expect(db.researchAttemptUsage([id])).toMatchObject([
      { status: "completed", runId: id, usage },
    ]);
    const sql = prepare.mock.calls[0]![0];
    const connection = prepare.mock.contexts[0] as DatabaseSync;
    prepare.mockRestore();
    const plan = connection.prepare("EXPLAIN " + sql).all(id);
    expect(plan.some((op) => String(op.p4).includes("json_extract"))).toBe(
      false,
    );
  } finally {
    db.close();
  }
});

it("admits interrupted and pending slots in run order without scanning settled slots", async () => {
  const { app, launch, dataDirectory } = await setup();
  const { id: runId } = await launch(7);
  await app.waitForIdle();
  const db = new Database(join(dataDirectory, "workspace.sqlite"));
  try {
    const add = (status: "pending" | "interrupted", repetition: number) =>
      db.insert("result", {
        id: "slot" + repetition,
        questionId: "q",
        runId,
        status,
        repetition,
        attemptIds: [],
      });
    const first = add("interrupted", 8),
      second = add("pending", 9);
    const next = () => db.nextReadyResult(runId);
    const prepare = vi.spyOn(DatabaseSync.prototype, "prepare");
    expect(next()).toEqual(first);
    const sql = prepare.mock.calls[0]![0];
    const connection = prepare.mock.contexts[0] as DatabaseSync;
    prepare.mockRestore();
    db.update("result", { ...first, status: "running" });
    expect(next()).toEqual(second);
    db.update("result", { ...first, status: "interrupted" });
    expect(next()).toEqual(first);
    const plan = connection.prepare("EXPLAIN QUERY PLAN " + sql).all(runId);
    expect(plan.map((row) => row.detail)).toEqual([
      expect.stringMatching(/SEARCH records USING INDEX ready_results/),
    ]);
  } finally {
    db.close();
  }
});
