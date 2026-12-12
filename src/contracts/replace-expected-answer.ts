import type { Json, Question } from "../contracts.js";

// Published formats have no marker distinguishing authored rules from defaults.
// Only an explicit request should let publication derive a replacement format.
export function replaceExpectedAnswer(
  question: Question,
  expected: Json,
  format: "preserve" | "derive" = "preserve",
): Question {
  return {
    ...question,
    expected,
    ...(format === "derive" ? { answerFormat: undefined } : {}),
  };
}
