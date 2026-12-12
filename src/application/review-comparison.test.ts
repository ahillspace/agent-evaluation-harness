import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import {
  fixtureAgent,
  fixtureRuntime,
} from "../../tests/fixtures/application.js";
import { createApplication } from "./application.js";

async function setup(runtime = fixtureRuntime()) {
  const dataDirectory = await mkdtemp(join(tmpdir(), "aeh-review-"));
  const app = await createApplication({ dataDirectory, runtime });
  onTestFinished(async () => {
    await app.close();
    await rm(dataDirectory, { recursive: true, force: true });
  });
  const bank = await app.execute("banks.create", {
    name: "Review",
    questions: [{ id: "q", text: "Count?", expected: 42 }],
  });
  const launch = async () =>
    (
      await app.execute("runs.launch", {
        bankRevisionId: bank.id,
        agent: fixtureAgent,
        repetitions: 2,
      })
    ).run.id;
  return { app, launch };
}

it("rejects a verdict combined with exclusion without saving or selecting a review", async () => {
  const { app, launch } = await setup();
  const runId = await launch();
  await app.waitForIdle();
  const before = await app.execute("runs.get", { runId });
  for (const verdict of [false, true]) {
    await expect(
      app.execute("runs.review-assessment", {
        runId,
        parentPassId: before.selectedAssessmentPassId!,
        name: "Conflicting review",
        overrides: [
          {
            resultId: before.results[0]!.id,
            verdict,
            exclude: true,
            note: "Checked.",
          },
        ],
      }),
    ).rejects.toMatchObject({ code: "invalid_input" });
  }
  const after = await app.execute("runs.get", { runId });
  expect(after.selectedAssessmentPassId).toBe(before.selectedAssessmentPassId);
  expect(after.assessmentPasses).toEqual(before.assessmentPasses);
});

it("rejects blank human edits and counts changes against the immediate parent", async () => {
  const { app, launch } = await setup();
  const runId = await launch();
  await app.waitForIdle();
  const view = await app.execute("runs.get", { runId });
  const first = view.results[0]!.id;
  const second = view.results[1]!.id;
  const input = {
    runId,
    parentPassId: view.selectedAssessmentPassId!,
    name: "Review",
  };
  for (const overrides of [
    [],
    [{ resultId: first, verdict: false }],
    [{ resultId: second, verdict: null, note: "  " }],
  ]) {
    await expect(
      app.execute("runs.review-assessment", { ...input, overrides }),
    ).rejects.toThrow();
  }
  expect(
    (await app.execute("runs.get", { runId })).assessmentPasses,
  ).toHaveLength(1);
  const parent = await app.execute("runs.review-assessment", {
    ...input,
    reviewer: "First",
    overrides: [
      { resultId: first, verdict: false, note: "Missing justification." },
    ],
  });
  expect(parent.coverage).toMatchObject({ reviewed: 1, overridden: 1 });
  const child = await app.execute("runs.review-assessment", {
    ...input,
    parentPassId: parent.id,
    reviewer: "Second",
    overrides: [{ resultId: second, verdict: null, note: "Checked." }],
  });
  const saved = await app.execute("runs.export-assessment", {
    runId,
    passId: child.id,
  });
  expect(saved.coverage).toMatchObject({ reviewed: 1, overridden: 0 });
  expect(saved.judgments[0]).toEqual(parent.judgments[0]);
  expect(saved.judgments[1]?.review?.reviewer).toBe("Second");
});

it("returns linked score set IDs independently from selected pass IDs", async () => {
  const { app, launch } = await setup();
  const runIds = [await launch(), await launch()];
  await app.waitForIdle();
  const runId = runIds[0]!;
  const view = await app.execute("runs.get", { runId });
  const compare = async () =>
    (await app.execute("runs.compare", { runIds })).rows[0]!;
  const original = await compare();
  expect(original.scoreSetId).toBe(view.scoreSets[0]!.id);
  expect(original.assessmentPass?.id).toBe(view.selectedAssessmentPassId);
  await app.execute("runs.review", {
    runId,
    resultId: view.results[0]!.id,
    scoreSetId: original.scoreSetId!,
    verdict: true,
  });
  const scores = await app.execute("runs.rescore", {
    runId,
    evaluatorRevisionId: view.run.manifest.evaluator.id,
  });
  const passes = (await app.execute("runs.get", { runId })).assessmentPasses!;
  await app.execute("runs.select-assessment", {
    runId,
    passId: passes.find((p) => p.id !== view.selectedAssessmentPassId)!.id,
  });
  expect((await compare()).scoreSetId).toBe(scores.id);
  await app.execute("runs.assess", {
    runId,
    name: "Independent",
    source: "deterministic",
  });
  expect((await compare()).scoreSetId).toBeNull();
});

it("warns when a selected snapshot is interrupted even after the run finishes", async () => {
  let start!: () => void;
  let finish!: () => void;
  const started = new Promise<void>((resolve) => {
    start = resolve;
  });
  const release = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const { app, launch } = await setup(
    fixtureRuntime({
      execute: async () => {
        start();
        await release;
        return { answer: 42, text: "42" };
      },
    }),
  );
  const runId = await launch();
  await started;
  try {
    await app.execute("runs.control", { runId, action: "pause" });
  } finally {
    finish();
  }
  await app.waitForIdle();
  const paused = await app.execute("runs.get", { runId });
  const reviewed = await app.execute("runs.review-assessment", {
    runId,
    parentPassId: paused.selectedAssessmentPassId!,
    name: "Paused review",
    overrides: [
      { resultId: paused.results[0]!.id, verdict: null, note: "Verified." },
    ],
  });
  await app.execute("runs.control", { runId, action: "resume" });
  const runIds = [runId, await launch()];
  await app.waitForIdle();
  await app.execute("runs.select-assessment", {
    runId,
    passId: reviewed.parentPassId!,
  });
  const comparison = await app.execute("runs.compare", { runIds });
  expect(comparison.rows[0]).toMatchObject({
    status: "completed",
    assessmentPass: { status: "interrupted" },
  });
  expect(comparison.comparable).toBe(false);
  expect(comparison.warnings.join(" ")).toContain("incomplete");
  await app.execute("runs.select-assessment", {
    runId,
    passId: paused.selectedAssessmentPassId!,
  });
  expect((await app.execute("runs.compare", { runIds })).comparable).toBe(true);
});

it("compares only the displayed scores when a caller supplies expected selections", async () => {
  const { app, launch } = await setup();
  const runId = await launch();
  const other = await launch();
  await app.waitForIdle();
  const runIds = [runId, other];
  const expectedPassIds = { [runId]: null, [other]: null };
  const original = await app.execute("runs.compare", {
    runIds,
    expectedPassIds,
  });
  const passId = original.rows[0]!.assessmentPass!.id;
  const saved = await app.execute("runs.assess", {
    runId,
    name: "Another tab",
    source: "deterministic",
  });
  for (const old of [null, passId]) {
    await expect(
      app.execute("runs.compare", {
        runIds,
        expectedPassIds: { ...expectedPassIds, [runId]: old },
      }),
    ).rejects.toThrow(/changed.*refresh/i);
  }
  const current = await app.execute("runs.compare", { runIds });
  expect(current.rows[0]?.assessmentPass?.id).toBe(saved.id);
  const confirmed = await app.execute("runs.compare", {
    runIds,
    expectedPassIds: { ...expectedPassIds, [runId]: saved.id },
  });
  expect(confirmed.rows[0]?.assessmentPass?.id).toBe(saved.id);
  await app.execute("runs.select-assessment", { runId, passId });
  await expect(
    app.execute("runs.compare", { runIds, expectedPassIds }),
  ).resolves.toMatchObject({ comparable: true });
  await expect(
    app.execute("runs.compare", {
      runIds,
      expectedPassIds: { [runId]: passId },
    }),
  ).rejects.toThrow(/each run/i);
  await expect(
    app.execute("runs.compare", {
      runIds,
      expectedPassIds,
      evaluatorRevisionId: "eval",
    }),
  ).rejects.toThrow(/evaluator/i);
});
