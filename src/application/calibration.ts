import type {
  BankRevision,
  CalibrationReport,
  EvaluatorSettings,
  Question,
  TargetConfig,
} from "../contracts.js";
import { managedAnswerGuidance } from "./managed-answer.js";
import { AppError, errorMessage } from "../domain/errors.js";
import { validateCustomSyntax } from "../evaluation/custom.js";
import { grade } from "../evaluation/scoring.js";
import { validateReference } from "../evaluation/typed-answers.js";
import {
  evaluatorEvidenceIssue,
  judgeExcluded,
} from "./evidence-requirements.js";

export async function validateEvaluator(
  bank: Pick<BankRevision, "questions">,
  settings: EvaluatorSettings,
): Promise<void> {
  for (const questionId of Object.keys(settings.questionOverrides))
    if (!bank.questions.some((question) => question.id === questionId))
      throw new AppError(
        "invalid_input",
        `Evaluator override names an unknown question: ${questionId}.`,
      );
  validateQuestionPolicies(bank.questions, settings);
  for (const example of settings.calibrationExamples ?? [])
    if (!bank.questions.some((question) => question.id === example.questionId))
      throw new AppError(
        "invalid_input",
        `Calibration example ${example.id} names an unknown question: ${example.questionId}.`,
      );
  for (const question of bank.questions) {
    const override = settings.questionOverrides[question.id];
    if ((override?.mode ?? settings.mode) !== "custom") continue;
    const issue = evaluatorEvidenceIssue({ ...settings, ...override });
    if (issue)
      throw new AppError(
        "unsupported_evidence",
        `Question ${question.id}: ${issue}`,
      );
  }
  await validateCustomGraders(bank.questions, settings);
}

export function validateQuestionPolicies(
  questions: Question[],
  settings: EvaluatorSettings,
): void {
  for (const question of questions) {
    try {
      validateReference(question.expected, {
        ...settings,
        ...settings.questionOverrides[question.id],
      });
    } catch (error) {
      throw new AppError(
        "invalid_input",
        `Question ${question.id}: ${(error as Error).message}`,
      );
    }
  }
}

/** Check only the questions selected for this launch or linked retry. */
export async function validateLaunchPolicies(
  questions: Question[],
  settings: EvaluatorSettings,
  targetKind: TargetConfig["kind"],
) {
  validateQuestionPolicies(questions, settings);
  await validateCustomGraders(questions, settings);
  return questions.map((question) => {
    const effective = {
      ...settings,
      ...settings.questionOverrides[question.id],
    };
    return {
      question,
      settings: effective,
      guidance:
        targetKind === "managed"
          ? managedAnswerGuidance(question, effective)
          : undefined,
    };
  });
}

export async function validateCustomGraders(
  questions: Question[],
  settings: EvaluatorSettings,
): Promise<void> {
  const checked = new Set<string>();
  for (const question of questions) {
    const override = settings.questionOverrides[question.id];
    if ((override?.mode ?? settings.mode) !== "custom") continue;
    if (judgeExcluded(settings, question.id)) continue;
    const code = override?.code ?? settings.code!;
    if (checked.has(code)) continue;
    try {
      await validateCustomSyntax(code);
    } catch (error) {
      throw new AppError(
        "invalid_input",
        `Question ${question.id}: could not compile custom evaluator. ${errorMessage(error)}`,
      );
    }
    checked.add(code);
  }
}

export async function calibrateSettings(
  bank: BankRevision,
  settings: EvaluatorSettings,
): Promise<CalibrationReport> {
  await validateEvaluator(bank, settings);
  const results: CalibrationReport["results"] = [];
  for (const example of settings.calibrationExamples ?? []) {
    const question = bank.questions.find(
      (item) => item.id === example.questionId,
    )!;
    const actual = await grade(
      question.expected,
      example.answer,
      { ...settings, ...settings.questionOverrides[question.id] },
      question.answerFormat,
    );
    results.push({
      id: example.id,
      questionId: question.id,
      expectedStatus: example.expectedStatus,
      actual,
      passed: actual.status === example.expectedStatus,
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  return {
    bankRevisionId: bank.id,
    total: results.length,
    passed: results.filter((item) => item.passed).length,
    results,
  };
}
