import type { JevAssessmentRecord } from "../contracts.js";

export function jevAnswerVerdict(
  assessment: Pick<JevAssessmentRecord, "status" | "checks"> | undefined,
): boolean | undefined {
  if (assessment?.status !== "completed" || !assessment.checks)
    return undefined;
  const choice = assessment.checks.answer.choice;
  // Confidence controls review warnings, not whether a recorded binary answer counts.
  return choice === "acceptable"
    ? true
    : choice === "incorrect"
      ? false
      : undefined;
}
