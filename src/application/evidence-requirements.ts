import type { EvaluatorSettings, JudgeConfig } from "../contracts.js";
import { judgeEvidenceRequirement } from "../contracts/answer-only-judge.js";
import { AppError } from "../domain/errors.js";
import {
  evaluatorEvidenceRequirement,
  evidenceSupports,
} from "../domain/evidence-requirements.js";

export function judgeExcluded(
  settings: EvaluatorSettings,
  questionId: string,
): boolean {
  return (
    (settings.questionOverrides[questionId]?.referenceDisposition ??
      settings.referenceDisposition) === "needs_review"
  );
}

export function evaluatorEvidenceIssue(
  settings: EvaluatorSettings,
  observation?: "answer-only" | "internal-activity",
): string | undefined {
  if (settings.referenceDisposition === "needs_review") return;
  const requirement = evaluatorEvidenceRequirement(settings);
  if (settings.mode === "custom" && requirement === "internal-activity")
    return "Custom evaluators receive only the answer and reference. They cannot inspect internal agent activity.";
  if (observation && !evidenceSupports(observation, requirement))
    return "This evaluator requires unavailable or unspecified evidence. Publish an evaluator revision declaring answer evidence before using an external agent.";
}

export function validateJudgeEvidence(
  judge: JudgeConfig,
  observation: "answer-only" | "internal-activity",
): void {
  const requirement = judgeEvidenceRequirement(judge);
  if (requirement === "internal-activity")
    throw new AppError(
      "unsupported_evidence",
      "The LLM judge can compare answers only. It does not receive internal activity.",
    );
  if (!evidenceSupports(observation, requirement))
    throw new AppError(
      "unsupported_evidence",
      "The LLM judge must declare answer evidence for an external agent. Update its requirements or disable judging.",
    );
}

export function validateTargetEvidence(input: {
  observation: "answer-only" | "internal-activity";
  questionIds: string[];
  evaluator: EvaluatorSettings;
  judge: JudgeConfig;
}): void {
  for (const questionId of input.questionIds) {
    const effective = {
      ...input.evaluator,
      ...input.evaluator.questionOverrides[questionId],
    };
    const issue = evaluatorEvidenceIssue(effective, input.observation);
    if (issue)
      throw new AppError(
        "unsupported_evidence",
        `Question ${questionId}: ${issue}`,
      );
  }
  if (input.judge.enabled)
    validateJudgeEvidence(input.judge, input.observation);
}
