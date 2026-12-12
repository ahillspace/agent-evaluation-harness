import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { fixtureRuntime } from "../../tests/fixtures/application.js";
import { createApplication } from "./application.js";

it("keeps an encoded decimal mismatch through saved-answer grading", async () => {
  const dataDirectory = await mkdtemp(join(tmpdir(), "aeh-encoded-"));
  const answer = '[{"amount":1000000000000000.01}]';
  const execute = vi.fn(async () => ({
    answer,
    text: answer,
    evidenceScope: "answer-only" as const,
  }));
  const app = await createApplication({
    dataDirectory,
    runtime: fixtureRuntime({ execute }),
  });
  try {
    const bank = await app.execute("banks.create", {
      name: "Sales",
      evaluator: { absoluteTolerance: 0 },
      questions: [
        {
          id: "sales",
          text: "Sales?",
          expected: {
            type: "table",
            columns: [{ name: "amount", type: "decimal" }],
            rows: [{ amount: 1000000000000000 }],
          },
        },
      ],
    });
    const { run } = await app.execute("runs.launch", {
      bankRevisionId: bank.id,
      target: {
        kind: "external",
        name: "Sales fixture",
        adapterId: "http",
        adapterVersion: 1,
        configuration: {},
      },
    });
    await app.waitForIdle();
    const runId = run.id;
    const view = await app.execute("runs.get", { runId });
    const evidence = await app.execute("runs.attempt", {
      runId,
      attemptId: view.results[0]!.completedAttemptId!,
    });
    expect(evidence.attempt.output?.answer).toBe(answer);
    const rescore = await app.execute("runs.rescore", {
      runId,
      evaluatorRevisionId: run.manifest.evaluator.id,
      publish: true,
    });
    expect([
      view.scoreSets[0]!.assessments[0]!.deterministic.status,
      rescore.assessments[0]!.deterministic.status,
    ]).toEqual(["incorrect", "incorrect"]);
    expect(execute).toHaveBeenCalledTimes(1);
  } finally {
    await app.close();
    await rm(dataDirectory, { recursive: true, force: true });
  }
});
