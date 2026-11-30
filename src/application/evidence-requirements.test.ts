import { expect, it } from "vitest";
import { evaluatorSettingsSchema, judgeSchema } from "../contracts.js";
import { validateTargetEvidence } from "./evidence-requirements.js";

it("rejects unsupported effective per-question checks before admission", () => {
  expect(() =>
    validateTargetEvidence({
      observation: "answer-only",
      questionIds: ["q"],
      evaluator: evaluatorSettingsSchema.parse({
        questionOverrides: { q: { mode: "custom", code: "return false;" } },
      }),
      judge: judgeSchema.parse({}),
    }),
  ).toThrow(/evidence/i);
  expect(() =>
    validateTargetEvidence({
      observation: "answer-only",
      questionIds: ["q"],
      evaluator: evaluatorSettingsSchema.parse({}),
      judge: judgeSchema.parse({}),
    }),
  ).not.toThrow();
});
it("rejects free-form optional judging without an answer evidence declaration", () => {
  const judge = judgeSchema.parse({
    enabled: true,
    agent: { harness: "codex", model: "fixture" },
    instructions: "Require a query tool call.",
  });
  expect(() =>
    validateTargetEvidence({
      observation: "answer-only",
      questionIds: ["q"],
      evaluator: evaluatorSettingsSchema.parse({}),
      judge,
    }),
  ).toThrow(/judge/i);
  expect(() =>
    validateTargetEvidence({
      observation: "answer-only",
      questionIds: ["q"],
      evaluator: evaluatorSettingsSchema.parse({}),
      judge: { ...judge, evidenceRequirement: "answer" },
    }),
  ).not.toThrow();
});
