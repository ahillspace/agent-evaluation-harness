import type { EvaluatorSettings, Question } from "../contracts.js";
import { defaultPublicFormat, deriveAnswerFormat } from "./answer-format.js";
import { canonical } from "./canonical.js";

type Prompt = Pick<Question, "text" | "context" | "evaluationGuidance">;

// A reference correction can change the answer without changing the task.
export function sameQuestionTask(a: Prompt, b: Prompt): boolean {
  return (
    a.text === b.text &&
    a.context === b.context &&
    a.evaluationGuidance === b.evaluationGuidance
  );
}

export function changedQuestionExclusions(
  previous: Question[],
  questions: Question[],
  settings: EvaluatorSettings,
): string[] {
  const excluded = new Map(
    previous
      .filter(
        ({ id }) =>
          (settings.questionOverrides[id]?.referenceDisposition ??
            settings.referenceDisposition) === "needs_review",
      )
      .map((question) => [question.id, question]),
  );
  const warnings: string[] = [];
  for (const question of questions) {
    const old = excluded.get(question.id);
    if (!old) continue;
    const publishedFormat =
      question.answerFormat ??
      defaultPublicFormat(deriveAnswerFormat(question.expected));
    if (
      !sameQuestionTask(old, question) ||
      canonical(old.answerFormat) !== canonical(publishedFormat)
    ) {
      const reason =
        settings.questionOverrides[question.id]?.referenceNote ??
        settings.referenceNote;
      warnings.push(`Question ${question.id} - ${reason}`);
    }
  }
  return warnings;
}
