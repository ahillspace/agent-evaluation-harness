import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  fixtureAgent as agent,
  fixtureRuntime,
} from "../../tests/fixtures/application.js";
import type { BankRevision } from "../contracts.js";
import { Database } from "../storage/database.js";
import { createApplication, type Application } from "./application.js";

let dataDirectory: string, app: Application, bank: BankRevision;
const runtime = fixtureRuntime();
const open = () => createApplication({ dataDirectory, runtime });

beforeEach(async () => {
  dataDirectory = await mkdtemp(join(tmpdir(), "aeh-score-basis-"));
  runtime.execute = fixtureRuntime().execute;
  app = await open();
  bank = await app.execute("banks.create", {
    name: "Counts",
    questions: [
      { id: "a", text: "Count A?", expected: 42 },
      { id: "b", text: "Count B?", expected: 43 },
      { id: "c", text: "Count C?", expected: 42 },
    ],
  });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await app.close();
  await rm(dataDirectory, { recursive: true, force: true });
});

it.each([
  {
    questionIds: ["a", "b", "c"],
    answerOnly: false,
    graded: 2,
    unscorable: 1,
    accuracy: 0.5,
    comparable: true,
  },
  {
    questionIds: ["c"],
    answerOnly: false,
    graded: 0,
    unscorable: 1,
    accuracy: null,
    comparable: false,
  },
  {
    questionIds: ["a", "b"],
    answerOnly: true,
    graded: 1,
    unscorable: 0,
    accuracy: 1,
    comparable: false,
  },
])(
  "compares the eligible deterministic grades for $questionIds in both modes",
  async ({ questionIds, answerOnly, comparable, ...metrics }) => {
    const draft = await app.execute("evaluators.draft", {
      name: "Set C aside",
      bankId: bank.bankId,
      settings: {
        questionOverrides: {
          b: { evidenceRequirement: "internal-activity" },
          c: {
            referenceDisposition: "needs_review",
            referenceNote: "Check C.",
          },
        },
      },
    });
    const evaluator = await app.execute("evaluators.publish", {
      draftId: draft.id,
      activate: true,
    });
    if (answerOnly)
      runtime.execute = async () => ({
        answer: 42,
        text: "42",
        evidenceScope: "answer-only",
      });
    const launch = async () =>
      (
        await app.execute("runs.launch", {
          bankRevisionId: bank.id,
          agent,
          questionIds,
        })
      ).run.id;
    const runIds = [await launch(), await launch()];
    await app.waitForIdle();
    await app.execute("runs.list", {});
    const get = vi.spyOn(Database.prototype, "get"),
      list = vi.spyOn(Database.prototype, "list");
    const selected = await app.execute("runs.compare", { runIds });
    const explicit = await app.execute("runs.compare", {
      runIds,
      evaluatorRevisionId: evaluator.id,
    });
    expect(selected.comparable).toBe(comparable);
    expect(explicit.comparable).toBe(comparable);
    for (const [index, row] of selected.rows.entries()) {
      expect(row).toMatchObject({
        ...metrics,
        scoreSetId: "original_" + row.runId,
        evaluatorRevisionId: evaluator.id,
      });
      expect(explicit.rows[index]).toMatchObject({
        ...metrics,
        scoreSetId: row.scoreSetId,
        evaluatorRevisionId: evaluator.id,
        questionDigest: row.questionDigest,
      });
    }
    const absent = await app.execute("runs.compare", {
      runIds,
      evaluatorRevisionId: "unpublished",
    });
    expect(absent.comparable).toBe(false);
    expect(absent.rows[0]).toMatchObject({
      scoreSetId: null,
      evaluatorRevisionId: null,
      accuracy: null,
      graded: 0,
    });
    expect(
      [...get.mock.calls, ...list.mock.calls].filter(
        ([kind]) => kind === "scoreSet",
      ),
    ).toEqual([]);
  },
);

it("links reviews only to the exact answer included in the requested score", async () => {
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
    const score = await app.execute("runs.rescore", {
      runId,
      evaluatorRevisionId: run.manifest.evaluator.id,
      publish: true,
    });
    const early = {
      runId,
      verdict: true,
      resultId: score.assessments[0]!.resultId,
    };
    await app.execute("runs.review", {
      ...early,
      scoreSetId: "original_" + runId,
    });
    await app.execute("runs.review", { ...early, scoreSetId: score.id });
    release();
    await app.waitForIdle();
    const view = await app.execute("runs.get", { runId });
    const late = { ...early, resultId: view.results[1]!.id };
    await app.execute("runs.review", late);
    await expect(
      app.execute("runs.review", { ...late, scoreSetId: "unknown" }),
    ).rejects.toMatchObject({ code: "invalid_input" });
    await expect(
      app.execute("runs.review", { ...late, scoreSetId: score.id }),
    ).rejects.toMatchObject({ code: "evidence_unavailable" });
    await app.close();
    const db = new Database(join(dataDirectory, "workspace.sqlite"));
    try {
      db.insert("scoreSet", {
        ...score,
        id: "mismatch",
        assessments: [
          {
            ...score.assessments[0]!,
            attemptId: view.results[1]!.completedAttemptId!,
          },
        ],
      });
    } finally {
      db.close();
    }
    app = await open();
    await expect(
      app.execute("runs.review", { ...early, scoreSetId: "mismatch" }),
    ).rejects.toMatchObject({ code: "evidence_unavailable" });
    await expect(
      app.execute("runs.review-assessment", {
        runId,
        parentPassId: "scores_mismatch",
        name: "Check",
        overrides: [
          { resultId: early.resultId, verdict: true, note: "Checked." },
        ],
      }),
    ).rejects.toMatchObject({ code: "evidence_unavailable" });
    expect((await app.execute("runs.get", { runId })).reviews).toHaveLength(3);
  } finally {
    release();
  }
});
