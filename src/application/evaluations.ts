import {
  authoredTask,
  comparisonQuestions,
  gradingQuestion,
} from "./grading-questions.js";
import type {
  Assessment,
  AssessmentPass,
  BankRevision,
  AttemptRecord,
  EvaluationPreview,
  EvaluatorRevision,
  HumanReview,
  ResultRecord,
  RunRecord,
  ScoreSet,
  ScoreSetSummary,
  TargetOutput,
} from "../contracts.js";
import { AppError } from "../domain/errors.js";
import { digest, id, now } from "../domain/identity.js";
import { grade } from "../evaluation/scoring.js";
import { Database } from "../storage/database.js";
import {
  calibrateSettings,
  validateCustomGraders,
  validateQuestionPolicies,
} from "./calibration.js";
import { readEvaluatorDraft } from "./catalog.js";
import { savedTarget } from "../contracts/targets.js";
import { tableOrdering } from "../contracts/evaluation-guidance.js";
import {
  evaluatorEvidenceIssue,
  judgeExcluded,
} from "./evidence-requirements.js";

export const originalScoreSetPrefix = "original_";
export function originalScoreSetId(runId: string): string {
  return originalScoreSetPrefix + runId;
}

export function supportedEvaluatorSettings(
  run: RunRecord,
  evaluator: EvaluatorRevision,
  questionId: string,
  scope: TargetOutput["evidenceScope"],
) {
  const effective = {
    ...evaluator.settings,
    ...evaluator.settings.questionOverrides[questionId],
  };
  const observation =
    scope ??
    (savedTarget(run.manifest).kind === "external"
      ? "answer-only"
      : "internal-activity");
  return evaluatorEvidenceIssue(effective, observation) ? undefined : effective;
}

export class EvaluationService {
  constructor(private readonly db: Database) {}
  summaries(run: RunRecord): ScoreSetSummary[] {
    const runId = run.id;
    const saved = this.db.scoreSetSummaries(runId);
    if (!saved.some((scores) => scores.kind === "original")) {
      const {
        settings: _settings,
        calibration,
        ...metadata
      } = run.manifest.evaluator;
      const evaluator = {
        ...metadata,
        ...(calibration
          ? {
              calibration: {
                bankRevisionId: calibration.bankRevisionId,
                total: calibration.total,
                passed: calibration.passed,
              },
            }
          : {}),
      };
      saved.unshift({
        id: originalScoreSetId(runId),
        runId,
        evaluator,
        createdAt: run.createdAt,
        kind: "original",
        published: false,
        assessments: this.db.assessmentSummaries(runId),
      });
    }
    return saved;
  }
  async recover(): Promise<void> {
    for (const result of this.db.completedResultsMissingAssessments()) {
      const run = this.db.require("run", result.runId);
      const attempt = this.db.require("attempt", result.completedAttemptId);
      const assessment = await this.assess(run, result, attempt);
      if (run.manifest.judge.enabled) {
        const request = this.db.judgeRequest(attempt.id);
        if (request !== undefined) assessment.judgeRequest = request;
        if (
          request !== undefined ||
          !judgeExcluded(run.manifest.evaluator.settings, result.questionId)
        ) {
          if (request === undefined) assessment.judgeSkipped = true;
          assessment.judgeError =
            "The engine stopped before the judge assessment was saved. Deterministic grading was recovered without another model call.";
        }
      }
      this.db.insert(
        "assessment",
        { ...assessment, id: id("assessment"), runId: run.id },
        true,
      );
      this.db.append({
        runId: run.id,
        attemptId: attempt.id,
        type: "evaluation.recovered",
        message: "Recovered deterministic grading from sealed evidence.",
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    for (const runId of this.db.runsMissingOriginalScores(
      originalScoreSetPrefix,
    ))
      this.sealOriginal(runId);
  }
  async assess(
    run: RunRecord,
    result: ResultRecord,
    attempt: AttemptRecord,
    evaluator = run.manifest.evaluator,
    referenceBank?: BankRevision,
  ): Promise<Assessment> {
    const question = gradingQuestion(run, result.questionId, referenceBank);
    if (!attempt.output || attempt.status !== "completed")
      throw new AppError(
        "evidence_unavailable",
        "The result has no completed, sealed answer.",
      );
    if (!this.db.verifyAttemptEvidence(attempt))
      throw new AppError(
        "evidence_integrity",
        "The saved answer does not match its sealed evidence hash.",
      );
    const effective = supportedEvaluatorSettings(
      run,
      evaluator,
      question.id,
      attempt.output.evidenceScope,
    );
    return {
      resultId: result.id,
      attemptId: attempt.id,
      deterministic: effective
        ? await grade(
            question.expected,
            attempt.output.answer,
            effective,
            question.answerFormat,
          )
        : {
            status: "unavailable",
            explanation:
              "The evaluator requires unavailable or unspecified evidence. Publish an answer-compatible revision before rescoring this answer.",
          },
    };
  }
  original(input: string | RunRecord): ScoreSet {
    const runId = typeof input === "string" ? input : input.id;
    const saved = this.db.get("scoreSet", originalScoreSetId(runId));
    if (saved) return saved;
    const run =
      typeof input === "string" ? this.db.require("run", input) : input;
    return {
      id: originalScoreSetId(runId),
      runId,
      evaluator: run.manifest.evaluator,
      createdAt: run.createdAt,
      kind: "original",
      assessments: this.db.list("assessment", { runId }),
      published: false,
    };
  }
  sealOriginal(runId: string): void {
    const original = this.original(runId);
    if (original.published) return;
    this.db.insert("scoreSet", { ...original, published: true }, true);
  }
  async rescore(
    runId: string,
    evaluatorRevisionId: string,
    publish: boolean,
    bankRevisionId?: string,
  ): Promise<ScoreSet> {
    const run = this.db.require("run", runId);
    const evaluator = this.db.require("evaluator", evaluatorRevisionId);
    if (evaluator.bankId !== run.manifest.bank.bankId)
      throw new AppError(
        "incompatible_basis",
        "The evaluator belongs to a different question bank.",
      );
    const referenceBank = this.referenceBasis(run, bankRevisionId);
    const assessments = await this.assessSaved(run, evaluator, referenceBank);
    const scoreSet = this.db.insert("scoreSet", {
      id: id("scores"),
      runId,
      evaluator,
      ...(referenceBank ? { referenceBank } : {}),
      createdAt: now(),
      kind: "rescore",
      assessments,
      published: publish,
    });
    this.db.append({
      runId,
      type: "evaluation.rescored",
      message: `Saved scoring under evaluator revision ${evaluator.number}.`,
      data: { scoreSetId: scoreSet.id, published: publish },
    });
    return scoreSet;
  }
  async validateSavedPolicies(
    run: RunRecord,
    evaluator: EvaluatorRevision,
    referenceBank: BankRevision | undefined,
    source: AssessmentPass["source"],
    results: ResultRecord[],
  ): Promise<void> {
    const questions = comparisonQuestions(run, results, referenceBank).map(
      ({ reference }) => reference,
    );
    if (referenceBank) {
      const authored = new Map(
        run.manifest.bank.questions.map((q) => [q.id, q]),
      );
      for (const reference of questions) {
        const original = authored.get(reference.id);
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
    }
    if (source !== "deterministic" && source !== "jev") return;
    const answered = new Set(
      results
        .filter((result) => result.completedAttemptId)
        .map((r) => r.questionId),
    );

    const { settings } = evaluator;
    const selected = questions.filter(
      (q) =>
        answered.has(q.id) &&
        (source !== "jev" || !judgeExcluded(settings, q.id)),
    );
    validateQuestionPolicies(selected, settings);
    if (
      source !== "deterministic" ||
      !selected.some(
        (q) =>
          (settings.questionOverrides[q.id]?.mode ?? settings.mode) ===
          "custom",
      )
    )
      return;
    // An unsupported answer stays unavailable. Only compile code that could run.
    const scopes = this.db.attemptEvidenceScopes(run.id);
    const supported = new Set<string>();
    for (const { questionId, completedAttemptId } of results) {
      if (
        completedAttemptId &&
        !supported.has(questionId) &&
        supportedEvaluatorSettings(
          run,
          evaluator,
          questionId,
          scopes.get(completedAttemptId)?.scope,
        )
      )
        supported.add(questionId);
    }
    await validateCustomGraders(
      selected.filter((q) => supported.has(q.id)),
      settings,
    );
  }
  private async assessSaved(
    run: RunRecord,
    evaluator: EvaluatorRevision,
    referenceBank?: BankRevision,
  ): Promise<Assessment[]> {
    const slots = this.db.list("result", { runId: run.id });
    await this.validateSavedPolicies(
      run,
      evaluator,
      referenceBank,
      "deterministic",
      slots,
    );
    const results = slots.filter(
      (r) => r.status === "completed" && r.completedAttemptId,
    );
    if (!results.length)
      throw new AppError(
        "evidence_unavailable",
        "This run has no completed answers to evaluate.",
      );
    const assessments: Assessment[] = [];
    for (const result of results) {
      assessments.push(
        await this.assess(
          run,
          result,
          this.db.require("attempt", result.completedAttemptId!),
          evaluator,
          referenceBank,
        ),
      );
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    return assessments;
  }
  referenceBasis(
    run: RunRecord,
    bankRevisionId?: string,
  ): BankRevision | undefined {
    if (!bankRevisionId) return undefined;
    const bank = this.db.require("bankRevision", bankRevisionId);
    if (bank.bankId !== run.manifest.bank.bankId)
      throw new AppError(
        "incompatible_basis",
        "The reference revision belongs to a different question bank.",
      );
    return bank;
  }
  private calibrationReference(bankId: string, bankRevisionId?: string) {
    const bank = this.db.require("bank", bankId);
    const reference = this.db.require(
      "bankRevision",
      bankRevisionId ?? bank.latestRevisionId,
    );
    if (reference.bankId !== bankId)
      throw new AppError(
        "incompatible_basis",
        "The calibration reference belongs to a different question bank.",
      );
    return reference;
  }
  async calibrate(
    draftId: string,
    bankRevisionId?: string,
    expectedVersion?: number,
  ) {
    const draft = readEvaluatorDraft(this.db, draftId, expectedVersion);
    return calibrateSettings(
      this.calibrationReference(draft.bankId, bankRevisionId),
      draft.settings,
    );
  }
  async preview(
    draftId: string,
    runIds: string[],
    bankRevisionId?: string,
    expectedVersion?: number,
  ): Promise<EvaluationPreview> {
    const draft = readEvaluatorDraft(this.db, draftId, expectedVersion);
    const reference = this.calibrationReference(draft.bankId, bankRevisionId);
    const evaluator: EvaluatorRevision = {
      ...draft,
      number: 0,
      digest: digest(draft.settings),
    };
    const runs = [];
    for (const runId of runIds) {
      const run = this.db.require("run", runId);
      if (run.manifest.bank.bankId !== draft.bankId)
        throw new AppError(
          "incompatible_basis",
          "Preview runs must belong to the draft question bank.",
        );
      const referenceBank = this.referenceBasis(run, bankRevisionId);
      const assessments = await this.assessSaved(run, evaluator, referenceBank);
      const previous = this.original(runId).assessments;
      runs.push({
        runId,
        name: run.name,
        assessments,
        rows: assessments.map((assessment) => {
          const result = this.db.require("result", assessment.resultId);
          const question = (
            referenceBank?.questions ?? run.manifest.questions
          ).find((item) => item.id === result.questionId)!;
          const before = previous.find(
            (item) => item.resultId === assessment.resultId,
          )?.deterministic;
          return {
            resultId: result.id,
            questionId: question.id,
            question: question.text,
            expected: question.expected,
            repetition: result.repetition,
            before,
            after: assessment.deterministic,
            changed: digest(before) !== digest(assessment.deterministic),
          };
        }),
        changes: assessments
          .map((assessment) => ({
            resultId: assessment.resultId,
            before: previous.find((a) => a.resultId === assessment.resultId)
              ?.deterministic,
            after: assessment.deterministic,
          }))
          .filter((change) => digest(change.before) !== digest(change.after)),
      });
    }
    const calibration = await calibrateSettings(reference, draft.settings);
    const { questions: _questions, ...summary } = reference;
    return {
      draft,
      runs,
      calibration,
      ...(bankRevisionId ? { referenceBank: summary } : {}),
    };
  }
  async publish(runId: string, scoreSetId: string): Promise<ScoreSet> {
    const scores = this.db.require("scoreSet", scoreSetId);
    if (scores.runId !== runId)
      throw new AppError(
        "invalid_input",
        "This score set belongs to a different run.",
      );
    if (scores.published) return scores;
    // A preview can predate validation changes and later answers in the same run.
    const captured = new Map(
      scores.assessments.map((a) => [a.resultId, a.attemptId]),
    );
    const results = this.db
      .list("result", { runId })
      .filter(
        (r) =>
          r.completedAttemptId && captured.get(r.id) === r.completedAttemptId,
      );
    if (results.length !== scores.assessments.length)
      throw new AppError(
        "evidence_unavailable",
        "The saved score no longer matches its captured attempts.",
      );
    await this.validateSavedPolicies(
      this.db.require("run", runId),
      scores.evaluator,
      scores.referenceBank,
      "deterministic",
      results,
    );
    return this.db.update("scoreSet", { ...scores, published: true });
  }
  review(input: Omit<HumanReview, "id" | "createdAt">): HumanReview {
    this.db.require("run", input.runId);
    const result = this.db.require("result", input.resultId);
    if (
      result.runId !== input.runId ||
      result.status !== "completed" ||
      !result.completedAttemptId
    )
      throw new AppError(
        "evidence_unavailable",
        "Review requires a completed result from this run.",
      );
    if (input.scoreSetId) {
      let included = this.db.scoreIncludesAttempt(
        input.runId,
        input.scoreSetId,
        result.id,
        result.completedAttemptId,
      );
      // Before the original score is sealed, its assessments are saved individually.
      if (
        included === undefined &&
        input.scoreSetId === originalScoreSetId(input.runId)
      )
        included = this.db.hasAssessment(result.id, result.completedAttemptId);
      if (included === undefined)
        throw new AppError(
          "invalid_input",
          "The score set does not belong to this run.",
        );
      if (!included)
        throw new AppError(
          "evidence_unavailable",
          "This score does not include the completed answer for this result.",
        );
    }
    return this.db.insert(
      "review",
      { ...input, id: id("review"), createdAt: now() },
      true,
    );
  }
}
