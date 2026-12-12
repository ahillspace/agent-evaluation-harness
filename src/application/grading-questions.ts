import type {
  BankRevision,
  Question,
  ResultRecord,
  RunRecord,
} from "../contracts.js";
import { tableOrdering } from "../contracts/evaluation-guidance.js";
import { digest } from "../domain/identity.js";
import { AppError } from "../domain/errors.js";

export function authoredTask({ expected: _expected, ...fields }: Question) {
  return fields;
}

export function validateCorrectedQuestion(
  run: RunRecord,
  original: Question | undefined,
  reference: Question,
): void {
  const launchSettings = {
    ...run.manifest.evaluator.settings,
    ...run.manifest.evaluator.settings.questionOverrides[reference.id],
  };
  if (
    !original ||
    digest(authoredTask(reference)) !== digest(authoredTask(original)) ||
    digest(tableOrdering(launchSettings, reference.expected)) !==
      digest(tableOrdering(launchSettings, original.expected))
  )
    throw new AppError(
      "incompatible_basis",
      `Question ${reference.id} changed. Corrected references must preserve the original question, context, tags, answer format and grading guidance.`,
    );
}

/** The agent saw the launch question, including generated evaluation guidance. */
export function gradingQuestion(
  run: RunRecord,
  questionId: string,
  referenceBank?: BankRevision,
): Question {
  const frozen = run.manifest.questions.find((q) => q.id === questionId);
  const reference = referenceBank
    ? referenceBank.questions.find((q) => q.id === questionId)
    : frozen;
  if (!frozen || !reference)
    throw new AppError(
      "evidence_unavailable",
      "The frozen question or its reference answer is unavailable.",
    );
  return { ...frozen, expected: reference.expected };
}

/** A failed-slot retry intentionally keeps a larger manifest than its actual task. */
export function comparisonQuestions(
  run: RunRecord,
  results: ResultRecord[],
  referenceBank = run.manifest.bank,
) {
  const frozen = new Map(run.manifest.questions.map((q) => [q.id, q]));
  const references = new Map(referenceBank.questions.map((q) => [q.id, q]));
  const ids = [...new Set(results.map((r) => r.questionId))].sort();
  return ids.map((id) => {
    const target = frozen.get(id),
      reference = references.get(id);
    if (!target || !reference)
      throw new AppError(
        "incompatible_basis",
        `Question ${id} is missing from the grading basis.`,
      );
    // Historical corrections could replace authored public fields as well as the answer.
    return { target: authoredTask(target), reference };
  });
}
