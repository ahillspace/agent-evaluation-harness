import { expect, it } from "vitest";
import { answerOnlyJevSettings } from "./answer-only-judge.js";

it("compares submitted answers against the answer key under the grading rules", () => {
  const settings = answerOnlyJevSettings();
  expect(settings.evidenceRequirement).toBe("answer");
  expect(settings.instructions).toContain("answer key");
  expect(settings.instructions).toContain("grading rules");
  expect(settings.checks.answer.instructions).toContain("answer key");
  expect(settings.checks.answer.criteria.acceptable).toContain("equivalent");
  expect(settings.checks.answer.criteria.incorrect).toContain("mismatch");
  expect(settings.instructions).not.toContain("questionable references");
});
