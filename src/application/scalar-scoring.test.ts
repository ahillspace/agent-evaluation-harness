import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  fixtureAgent,
  fixtureRuntime,
} from "../../tests/fixtures/application.js";
import { createApplication } from "./application.js";

it("preserves managed numeric list semantics and custom evidence in all deterministic exports", async () => {
  const directory = await mkdtemp(join(tmpdir(), "aeh-scoring-"));
  let calls = 0;
  const runtime = fixtureRuntime({
    execute: async ({ question }) => {
      calls++;
      const answer = question.id === "list" ? ["1", "2"] : 42;
      return { answer, text: JSON.stringify(answer) };
    },
  });
  const app = await createApplication({ dataDirectory: directory, runtime });
  try {
    const bank = await app.execute("banks.create", {
      name: "Scalar grading",
      questions: [
        {
          id: "list",
          text: "IDs",
          expected: [1, 2],
          answerFormat: { type: "list", itemType: "integer" },
        },
        {
          id: "custom",
          text: "Count",
          expected: { type: "numeric", value: 42 },
        },
      ],
      evaluator: {
        unwrapSingleton: true,
        questionOverrides: {
          custom: {
            mode: "custom",
            code: "return {verdict:input.expected.value === input.answer, details:false};",
          },
        },
      },
    });
    const { run } = await app.execute("runs.launch", {
      bankRevisionId: bank.id,
      agent: fixtureAgent,
    });
    await app.waitForIdle();
    const runId = run.id;
    await app.execute("runs.rescore", {
      runId,
      evaluatorRevisionId: run.manifest.evaluator.id,
      publish: true,
    });
    await app.execute("runs.assess", {
      runId,
      name: "Replay",
      source: "deterministic",
    });
    const view = await app.execute("runs.get", { runId });
    expect(view.assessmentPasses).toHaveLength(3);
    const customId = view.results.find(
      (result) => result.questionId === "custom",
    )!.id;
    for (const pass of view.assessmentPasses!) {
      const saved = await app.execute("runs.export-assessment", {
        runId,
        passId: pass.id,
      });
      expect(saved.coverage.correct).toBe(2);
      expect(
        saved.judgments.find((j) => j.resultId === customId),
      ).toMatchObject({ details: false });
    }
    expect(calls).toBe(2);
  } finally {
    await app.close();
    await rm(directory, { recursive: true, force: true });
  }
});
