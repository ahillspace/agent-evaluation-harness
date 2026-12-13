import {
  validateCorrectedQuestion,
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
import { managedAnswerGuidance } from "./managed-answer.js";
import { savedTarget } from "../contracts/targets.js";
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

// An older cancellation could freeze the aggregate before a grade was saved.
// Keep captured grades and fill only gaps for the same sealed answers.
function originalAssessments<T extends Assessment>(
  results: ResultRecord[],
  captured: T[],
  load: () => T[],
) {
  const missing = new Map<string, string>();
  for (const result of results)
    if (result.status === "completed" && result.completedAttemptId)
      missing.set(result.id, result.completedAttemptId);
  const assessments: T[] = [];
  function include(grades: T[]) {
    for (const grade of grades) {
      if (missing.get(grade.resultId) !== grade.attemptId) continue;
      assessments.push(grade);
      missing.delete(grade.resultId);
    }
  }
  include(captured);
  if (missing.size) include(load());
  return { assessments, complete: missing.size === 0 };
}

export class EvaluationService {
  constructor(private readonly db: Database) {}
  summaries(run: RunRecord, results: ResultRecord[]): ScoreSetSummary[] {
    const runId = run.id;
    const saved = this.db.scoreSetSummaries(runId);
    let original = saved.find((scores) => scores.kind === "original");
    if (!original) {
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
      original = {
        id: originalScoreSetId(runId),
        runId,
        evaluator,
        createdAt: run.createdAt,
        kind: "original",
        published: false,
        assessments: [],
      };
      saved.unshift(original);
    }
    original.assessments = originalAssessments(
      results,
      original.assessments,
      () => this.db.assessmentSummaries(runId),
    ).assessments;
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
  originalDeterministic(runId: string, results: ResultRecord[]) {
    return originalAssessments(
      results,
      this.db.deterministicAssessments(runId, originalScoreSetId(runId)),
      () => this.db.deterministicAssessments(runId),
    ).assessments;
  }
  original(input: string | RunRecord, results?: ResultRecord[]): ScoreSet {
    return this.readOriginal(input, results).score;
  }
  private readOriginal(input: string | RunRecord, results?: ResultRecord[]) {
    const runId = typeof input === "string" ? input : input.id;
    const saved = this.db.get("scoreSet", originalScoreSetId(runId));
    const { assessments, complete } = originalAssessments<Assessment>(
      results ?? this.db.list("result", { runId }),
      saved?.assessments ?? [],
      () => this.db.list("assessment", { runId }),
    );
    if (saved) return { score: { ...saved, assessments }, complete };
    const run =
      typeof input === "string" ? this.db.require("run", input) : input;
    const score: ScoreSet = {
      id: originalScoreSetId(runId),
      runId,
      evaluator: run.manifest.evaluator,
      createdAt: run.createdAt,
      kind: "original",
      assessments,
      published: false,
    };
    return { score, complete };
  }
  sealOriginal(runId: string): void {
    const { score, complete } = this.readOriginal(runId);
    if (score.published || !complete) return;
    this.db.insert("scoreSet", { ...score, published: true }, true);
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
      for (const reference of questions)
        validateCorrectedQuestion(run, authored.get(reference.id), reference);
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
      source === "deterministic" &&
      savedTarget(run.manifest).kind === "managed"
    ) {
      for (const question of selected) {
        managedAnswerGuidance(
          question,
          {
            ...settings,
            ...settings.questionOverrides[question.id],
          },
          "rescore",
        );
      }
    }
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
      const previous = new Map(
        this.original(runId).assessments.map(({ resultId, deterministic }) => [
          resultId,
          deterministic,
        ]),
      );
      const questions = new Map(
        (referenceBank?.questions ?? run.manifest.questions).map((question) => [
          question.id,
          question,
        ]),
      );
      const rows = assessments.map(({ resultId, deterministic: after }) => {
        const result = this.db.require("result", resultId);
        const question = questions.get(result.questionId)!;
        const before = previous.get(resultId);
        return {
          resultId,
          questionId: question.id,
          question: question.text,
          expected: question.expected,
          repetition: result.repetition,
          before,
          after,
          changed: digest(before) !== digest(after),
        };
      });
      runs.push({
        runId,
        name: run.name,
        assessments,
        rows,
        changes: rows
          .filter((row) => row.changed)
          .map(({ resultId, before, after }) => ({ resultId, before, after })),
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
    if (scores.kind === "original") return this.original(runId);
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
      // Individual grades can also complete an older, prematurely sealed original.
      if (!included && input.scoreSetId === originalScoreSetId(input.runId))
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
