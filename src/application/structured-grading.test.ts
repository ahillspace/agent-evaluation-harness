import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import {
  fixtureAgent as agent,
  fixtureRuntime,
} from "../../tests/fixtures/application.js";
import { createApplication } from "./application.js";
import { EvaluationService } from "./evaluations.js";

it.each(["text", "custom"] as const)(
  "keeps %s grades stable across calibration, sealing, recovery and rescore",
  async (mode) => {
    const dataDirectory = await mkdtemp(join(tmpdir(), "aeh-structured-"));
    const rows = [{ z: 1, a: 2 }];
    const execute = vi.fn(async () => ({ answer: rows, text: "done" }));
    const open = () =>
      createApplication({
        dataDirectory,
        runtime: fixtureRuntime({ execute }),
      });
    let app = await open();
    try {
      const bank = await app.execute("banks.create", {
        name: "Table",
        questions: [
          {
            id: "q",
            text: "Counts",
            expected: {
              type: "table",
              columns: [
                { name: "z", type: "integer" },
                { name: "a", type: "integer" },
              ],
              rows,
            },
          },
        ],
        evaluator: {
          mode,
          ...(mode === "custom"
            ? {
                code: "return {verdict:JSON.stringify(input.expected.rows)===JSON.stringify(input.answer)};",
              }
            : {}),
          calibrationExamples: [
            {
              id: "positive",
              questionId: "q",
              answer: rows,
              expectedStatus: "correct",
            },
            {
              id: "negative",
              questionId: "q",
              answer: [{ z: 1, a: 3 }],
              expectedStatus: "incorrect",
            },
          ],
        },
      });
      const launch = async () => {
        const { run } = await app.execute("runs.launch", {
          bankRevisionId: bank.id,
          agent,
        });
        await app.waitForIdle();
        return run;
      };
      const original = await launch();
      expect(original.manifest.evaluator.calibration?.passed).toBe(2);
      const failOnce = vi
        .spyOn(EvaluationService.prototype, "assess")
        .mockRejectedValueOnce(new Error("Stopped after sealing"));
      const interrupted = await launch();
      failOnce.mockRestore();
      await app.close();
      app = await open();
      for (const { id: runId, manifest } of [original, interrupted]) {
        const view = await app.execute("runs.get", { runId });
        if (runId === interrupted.id)
          expect(
            view.events.some((event) => event.type === "evaluation.recovered"),
          ).toBe(true);
        const rescore = await app.execute("runs.rescore", {
          runId,
          evaluatorRevisionId: manifest.evaluator.id,
          publish: false,
        });
        expect(rescore.assessments[0]?.deterministic.status).toBe("correct");
        expect(view.scoreSets[0]?.assessments[0]?.deterministic.status).toBe(
          "correct",
        );
      }
      expect(execute).toHaveBeenCalledTimes(2);
      expect(Object.keys(rows[0]!)).toEqual(["z", "a"]);
    } finally {
      vi.restoreAllMocks();
      await app.close();
      await rm(dataDirectory, { recursive: true, force: true });
    }
  },
);
