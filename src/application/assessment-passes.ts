import { join } from "node:path";
import { mkdir } from "node:fs/promises";
import {
  jsonSchema,
  judgeSchema,
  jevJudgeSelectionSchema,
  type Assessment,
  type AssessmentPass,
  type AssessmentPassSummary,
  type CommandInput,
  type PassJudgment,
  type RuntimePort,
  type RunRecord,
  type RunView,
  type JevAssessmentRecord,
  type JevAssessmentSummary,
} from "../contracts.js";
import type { RunEvidence } from "./runs.js";
import { Database, type RunListing } from "../storage/database.js";
import { AppError, errorMessage } from "../domain/errors.js";
import { digest, id, now } from "../domain/identity.js";
import {
  EvaluationService,
  originalScoreSetId,
  supportedEvaluatorSettings,
} from "./evaluations.js";
import { judgeExcluded } from "./evidence-requirements.js";
import { comparisonQuestions, gradingQuestion } from "./grading-questions.js";
import {
  judgeRequest,
  invokeJudge,
  llmJudgment,
  resolveJudge,
} from "./llm-judge.js";
import { JevService } from "./jev.js";
import { jevAnswerVerdict } from "../domain/jev-answer.js";

type PassRead = RunEvidence<RunListing> & { scoreSets?: RunView["scoreSets"] };
function hasFrozenQuestions(run: RunListing): run is RunRecord {
  return "questions" in run.manifest;
}
type AssessmentReceipt = { key: string; hash: string };

export function originalDeterministicId(runId: string): string {
  return `original_deterministic_${runId}`;
}
export function selectedPassId(
  run: Pick<RunRecord, "id" | "selectedAssessmentPassId">,
): string {
  return run.selectedAssessmentPassId ?? originalDeterministicId(run.id);
}

// An interrupted original keeps its ID when the Run resumes. Sealed passes never change.
export function reviewVersion(pass: AssessmentPass) {
  if (
    pass.status !== "interrupted" ||
    pass.id !== `original_${pass.source}_${pass.runId}`
  )
    return;
  return digest({
    id: pass.id,
    judgments: pass.judgments.map((j) => [
      j.resultId,
      j.attemptId,
      j.status,
      j.explanation,
    ]),
  });
}

function passRates(coverage: AssessmentPass["coverage"]) {
  const accuracy = coverage.judged ? coverage.correct / coverage.judged : null;
  return {
    accuracy,
    judgedAccuracy: accuracy,
    eligibleOutcome: coverage.eligible
      ? coverage.correct / coverage.eligible
      : null,
  };
}
const scorePassPrefix = "scores_";
const findingSnapshotPrefix = "finding_snapshot_";

function originalSources(run: RunListing) {
  const sources: AssessmentPass["source"][] = ["deterministic"];
  if (run.manifest.judge.enabled) sources.push("llm");
  if (run.manifest.jevJudge) sources.push("jev");
  return sources;
}

export function linkedScoreSetId(
  pass: Pick<AssessmentPass, "id" | "runId">,
): string | null {
  if (pass.id.startsWith(scorePassPrefix))
    return pass.id.slice(scorePassPrefix.length);
  if (
    pass.id === originalDeterministicId(pass.runId) ||
    pass.id === `original_llm_${pass.runId}`
  )
    return originalScoreSetId(pass.runId);
  return null;
}

type PassMetadata = Omit<AssessmentPass, "judgments"> & {
  judgments?: PassJudgment[];
};

export function summarizePass(pass: PassMetadata): AssessmentPassSummary {
  const {
    configuration: _configuration,
    judgments: _judgments,
    basis,
    ...summary
  } = pass;
  const {
    eligibleResultIds: _eligible,
    excludedResultIds: _excluded,
    ...referenceBasis
  } = basis;
  return { ...summary, ...passRates(pass.coverage), basis: referenceBasis };
}
const omittedAnswer = "No sealed answer was included in this score.";

function scoreSnapshot(scores: { assessments: Assessment[] }) {
  return new Map(scores.assessments.map((a) => [a.resultId, a]));
}

function deterministicJudgment(
  judgment: PassJudgment,
  verdict: Assessment["deterministic"],
): PassJudgment {
  return {
    ...judgment,
    status:
      verdict.status === "unavailable"
        ? "unjudged"
        : verdict.status === "unscorable"
          ? "excluded"
          : verdict.status,
    ...(verdict.status === "unavailable"
      ? { reason: "unsupported_evidence" }
      : {}),
    explanation: verdict.explanation,
    ...(verdict.details !== undefined ? { details: verdict.details } : {}),
  };
}

function pendingOriginalJudgment(
  source: AssessmentPass["source"],
  j: PassJudgment,
): j is PassJudgment & { attemptId: string } {
  return (
    !!j.attemptId &&
    j.status === "unjudged" &&
    !j.reason &&
    j.response === undefined &&
    (j.explanation === "Assessment pending." ||
      (source === "jev" && j.explanation === "No classification returned."))
  );
}

function needsJudgment(judgment: PassJudgment): boolean {
  return (
    !!judgment.attemptId &&
    !judgment.reason &&
    (judgment.status === "error" ||
      (judgment.status === "unjudged" &&
        judgment.response === undefined &&
        !judgment.jevAssessmentId))
  );
}

function needsFindingRetryCorrection(pass: AssessmentPassSummary): boolean {
  // Older snapshots counted pending requests as retryable alongside errors.
  return (
    (pass.source === "llm" || pass.source === "jev") &&
    pass.id.startsWith(findingSnapshotPrefix) &&
    pass.retryableJudgments !== pass.coverage.errors
  );
}

function findingJudgments(pass: AssessmentPass): PassJudgment[] {
  if (pass.source !== "llm" && pass.source !== "jev") return pass.judgments;
  // A finding freezes the moment a report was filed. Only the original
  // assessment can establish whether a pending judge call actually failed.
  return pass.judgments.map((j) =>
    j.status === "unjudged" && needsJudgment(j)
      ? { ...j, reason: "pending_original" }
      : j,
  );
}

function retryEligibility(pass: AssessmentPass) {
  const retryableJudgments =
    pass.source === "human" || pass.status === "running"
      ? 0
      : pass.judgments.filter(needsJudgment).length;
  const retryUnavailableReason = retryableJudgments
    ? undefined
    : pass.status === "running"
      ? "Wait for this assessment to finish."
      : pass.source === "human"
        ? "Retry the computed parent assessment before deriving another human review."
        : pass.judgments.some((j) => j.reason === "pending_original")
          ? "Check the original assessment once it finishes to retry any failures."
          : pass.judgments.some((j) => j.reason === "unsupported_evidence")
            ? "Create a new assessment compatible with the available evidence."
            : "No failed judgments to retry. Failed executions require an execution retry. Completed abstentions remain recorded.";
  return { retryableJudgments, retryUnavailableReason };
}

export function measurePass(pass: AssessmentPass): AssessmentPass {
  const eligible = new Set(pass.basis.eligibleResultIds);
  const coverage = {
    eligible: eligible.size,
    answered: 0,
    judged: 0,
    correct: 0,
    incorrect: 0,
    unjudged: 0,
    errors: 0,
    excluded: pass.basis.excludedResultIds.length,
    reviewed: pass.coverage.reviewed,
    overridden: pass.coverage.overridden,
  };
  for (const { resultId, attemptId, status } of pass.judgments) {
    if (!eligible.has(resultId)) continue;
    if (attemptId) coverage.answered++;
    if (status === "error") coverage.errors++;
    else if (
      status === "correct" ||
      status === "incorrect" ||
      status === "unjudged"
    )
      coverage[status]++;
  }
  coverage.judged = coverage.correct + coverage.incorrect;
  return {
    ...pass,
    ...retryEligibility(pass),
    coverage,
    ...passRates(coverage),
  };
}
export class AssessmentPassService {
  constructor(
    private readonly db: Database,
    private readonly evaluations: EvaluationService,
    private readonly jev: JevService,
    private readonly runtime: RuntimePort,
    private readonly directory: string,
  ) {}
  private reconcileScore(pass: AssessmentPass, read?: RunView): AssessmentPass {
    // Older published passes could take a pending or excluded slot's answer
    // from the Run after rescoring. Only the saved score can establish membership.
    if (
      !pass.id.startsWith(scorePassPrefix) ||
      !pass.judgments.some(
        (j) =>
          j.attemptId &&
          (j.status === "excluded" || (j.status === "unjudged" && !j.reason)),
      )
    )
      return pass;
    const scoreId = pass.id.slice(scorePassPrefix.length);
    const snapshot = scoreSnapshot(
      read?.scoreSets.find((score) => score.id === scoreId) ??
        this.db.require("scoreSet", scoreId),
    );
    const judgments = pass.judgments.map((j): PassJudgment => {
      if (!j.attemptId || snapshot.get(j.resultId)?.attemptId === j.attemptId)
        return j;
      return {
        resultId: j.resultId,
        status: j.status === "excluded" ? "excluded" : "unjudged",
        explanation: j.status === "excluded" ? j.explanation : omittedAnswer,
      };
    });
    return measurePass({ ...pass, judgments });
  }
  private withLegacyReasons(
    pass: AssessmentPass,
    observedRun?: RunRecord,
  ): AssessmentPass {
    if (needsFindingRetryCorrection(pass)) {
      const projected = { ...pass, judgments: findingJudgments(pass) };
      return { ...projected, ...retryEligibility(projected) };
    }
    // Version 5 stored unavailable and unfinished judgments as unjudged.
    const unmarked = (
      j: PassJudgment,
    ): j is PassJudgment & { attemptId: string } =>
      j.status === "unjudged" && !!j.attemptId && !j.reason;
    if (pass.source !== "deterministic" || !pass.judgments.some(unmarked))
      return pass;
    const run = observedRun ?? this.db.require("run", pass.runId);
    const evaluator =
      pass.configuration.evaluator ??
      this.db.require("evaluator", pass.basis.evaluatorRevisionId);
    const scopes = this.db.attemptEvidenceScopes(pass.runId);
    const judgments = pass.judgments.map((j): PassJudgment => {
      if (!unmarked(j)) return j;
      const evidence = scopes.get(j.attemptId);
      if (
        evidence &&
        !supportedEvaluatorSettings(
          run,
          evaluator,
          evidence.questionId,
          evidence.scope,
        )
      )
        return { ...j, reason: "unsupported_evidence" };
      return j;
    });
    const projected = { ...pass, judgments };
    return { ...projected, ...retryEligibility(projected) };
  }
  private originalJudgments(
    pass: AssessmentPass,
    original: Map<string, Assessment>,
    classifications: Map<string, JevAssessmentSummary>,
    details: boolean,
  ) {
    const { source } = pass;
    let complete = true;
    const judgments = pass.judgments.map((j) => {
      if (!pendingOriginalJudgment(source, j)) return j;
      if (source === "jev") {
        const record = classifications.get(j.attemptId);
        if (!record || record.status === "pending") complete = false;
        return record ? this.jevJudgment(j, record) : j;
      }
      const assessment = original.get(j.resultId);
      if (assessment?.attemptId !== j.attemptId) {
        complete = false;
        if (source !== "llm" || !details) return j;
        const request = this.db.judgeRequest(j.attemptId);
        return request === undefined ? j : { ...j, request };
      }
      if (source === "deterministic")
        return deterministicJudgment(j, assessment.deterministic);
      return llmJudgment(j, assessment);
    });
    return { judgments, complete };
  }
  private progress(
    pass: AssessmentPass,
    details: boolean,
    read?: RunView,
  ): AssessmentPass {
    // A v6 read could freeze a failed run's originals before startup restored
    // its grades. Reconcile the missing slots without rewriting that pass.
    if (pass.status !== "running") {
      if (
        pass.id === `original_${pass.source}_${pass.runId}` &&
        pass.judgments.some((j) => pendingOriginalJudgment(pass.source, j))
      ) {
        const grades =
          pass.source === "jev"
            ? []
            : !details
              ? this.db.assessmentSummaries(pass.runId)
              : pass.source === "deterministic"
                ? this.db.deterministicAssessments(pass.runId)
                : this.db.list("assessment", { runId: pass.runId });
        const jev =
          pass.source === "jev" ? this.db.jevSummaries(pass.runId) : [];
        const { judgments } = this.originalJudgments(
          pass,
          new Map(grades.map((a) => [a.resultId, a])),
          new Map(
            jev
              .filter((a) => a.kind === "original")
              .map((a) => [a.attemptId, a]),
          ),
          details,
        );
        return measurePass({ ...pass, judgments });
      }
      return this.withLegacyReasons(this.reconcileScore(pass, read), read?.run);
    }
    return measurePass({
      ...pass,
      judgments: this.db.assessmentJudgments(pass, details),
    });
  }
  recover(): void {
    for (const saved of this.db.list("assessmentPass", { status: "running" })) {
      const pass = this.withLegacyReasons(this.progress(saved, true));
      this.seal(saved, this.interrupted(saved, pass));
    }
  }
  private interrupted(
    saved: AssessmentPass,
    pass: AssessmentPass,
  ): AssessmentPass {
    return measurePass({
      ...pass,
      status: "interrupted",
      finishedAt: now(),
      judgments: pass.judgments.map((j, index) => {
        if (j.status !== "unjudged") return j;
        // Reconcile new requests only. Carried abstentions stay as recorded.
        if (
          j.jevAssessmentId &&
          j.jevAssessmentId !== saved.judgments[index]?.jevAssessmentId
        )
          return this.jevJudgment(
            j,
            this.db.require("jevAssessment", j.jevAssessmentId),
          );
        if (!needsJudgment(j)) return j;
        return {
          ...j,
          status: "error",
          explanation:
            "Assessment interrupted. Retry this saved pass to assess unfinished answers.",
        };
      }),
    });
  }
  private seal(initial: AssessmentPass, pass: AssessmentPass): void {
    this.db.sealAssessment(pass, () => {
      this.db.append({
        runId: pass.runId,
        type: `assessment.${pass.status}`,
        message:
          pass.status === "interrupted"
            ? `Assessment interrupted: ${pass.name}.`
            : `Saved assessment: ${pass.name}.`,
        data: { passId: pass.id, source: pass.source },
      });
      if (pass.source !== "jev") return;
      const { runId } = pass;
      for (const [index, judgment] of pass.judgments.entries()) {
        const questionId = judgment.flaggedReferenceQuestionId;
        // A retry can carry a classification from an earlier pass.
        if (
          !questionId ||
          judgment.jevAssessmentId === initial.judgments[index]?.jevAssessmentId
        )
          continue;
        const findingId = `finding_${digest({ runId, questionId, kind: "reference" }).slice(0, 24)}`;
        if (this.db.get("bankFinding", findingId)) continue;
        this.db.insert("bankFinding", {
          id: findingId,
          bankId: pass.configuration.jevJudge!.profile.bankId,
          bankRevisionId: pass.basis.bankRevisionId,
          questionId,
          kind: "reference",
          status: "open",
          title: "Jev flagged a possible reference issue",
          note: judgment.explanation,
          createdAt: now(),
          runId,
          resultId: judgment.resultId,
          passId: pass.id,
        });
      }
    });
  }
  private evidence(runId: string, read?: PassRead) {
    if (!read)
      return {
        results: this.db.list("result", { runId }),
        hashes: this.db.attemptEvidenceHashes(runId),
      };
    const hashes = new Map<string, string>();
    for (const attempt of read.attempts)
      if (attempt.status === "completed" && attempt.evidenceHash)
        hashes.set(attempt.id, attempt.evidenceHash);
    return { results: read.results, hashes };
  }
  private skeleton(
    run: RunRecord,
    source: AssessmentPass["source"],
    name: string,
    configuration: AssessmentPass["configuration"],
    passId = id("pass"),
    { results, hashes } = this.evidence(run.id),
    snapshot?: Map<string, Assessment>,
  ): AssessmentPass {
    const evaluator = configuration.evaluator ?? run.manifest.evaluator;
    const referenceBank = configuration.referenceBank ?? run.manifest.bank;
    const excluded = new Set(
      results
        .filter((result) =>
          judgeExcluded(evaluator.settings, result.questionId),
        )
        .map((r) => r.id),
    );
    const judgments = results.map((result): PassJudgment => {
      const { id: resultId, questionId } = result;
      // Publication may be deferred until more answers have arrived.
      const attemptId = snapshot
        ? snapshot.get(resultId)?.attemptId
        : result.completedAttemptId;
      const evidenceHash = attemptId ? hashes.get(attemptId) : undefined;
      if (attemptId && !evidenceHash)
        throw new AppError(
          "evidence_unavailable",
          "The saved assessment is missing sealed answer evidence.",
        );
      const judgment: PassJudgment = {
        resultId,
        ...(attemptId ? { attemptId, evidenceHash } : {}),
        status: "unjudged",
        explanation: attemptId
          ? "Assessment pending."
          : snapshot
            ? omittedAnswer
            : `Execution ${result.status}; no sealed answer.`,
      };
      if (excluded.has(resultId)) {
        judgment.status = "excluded";
        judgment.explanation =
          evaluator.settings.questionOverrides[questionId]?.referenceNote ??
          evaluator.settings.referenceNote ??
          "Excluded by the selected reference policy.";
      }
      return judgment;
    });
    return measurePass({
      id: passId,
      runId: run.id,
      name,
      source,
      status: "running",
      createdAt: now(),
      configuration: { ...configuration, referenceBank },
      basis: {
        bankRevisionId: referenceBank.id,
        bankRevisionNumber: referenceBank.number,
        evaluatorRevisionId: evaluator.id,
        eligibleResultIds: results
          .filter((r) => !excluded.has(r.id))
          .map((r) => r.id),
        excludedResultIds: [...excluded],
        referenceHash: digest(
          comparisonQuestions(run, results, referenceBank).map(
            ({ reference: { id, expected } }) => ({ id, expected }),
          ),
        ),
      },
      judgments,
      coverage: {
        eligible: 0,
        answered: 0,
        judged: 0,
        correct: 0,
        incorrect: 0,
        unjudged: 0,
        errors: 0,
        excluded: 0,
        reviewed: 0,
        overridden: 0,
      },
      accuracy: null,
      judgedAccuracy: null,
    });
  }
  private visible(run: RunListing, passId: string): boolean {
    return (
      !passId.startsWith(findingSnapshotPrefix) ||
      passId === run.selectedAssessmentPassId
    );
  }
  summaries(read: RunEvidence<RunListing>): AssessmentPassSummary[] {
    const { run } = read;
    const saved = this.db
      .assessmentPassSummaries(run.id)
      .filter(({ summary }) => this.visible(run, summary.id))
      .map(({ summary, stale }) => {
        // Running checkpoints and legacy reasons can change the displayed counts.
        if (
          stale ||
          summary.status === "running" ||
          needsFindingRetryCorrection(summary)
        ) {
          const [pass] = this.db.assessmentPassObservations(run.id, summary.id);
          if (!pass)
            throw new AppError(
              "not_found",
              "The saved assessment is unavailable.",
            );
          return summarizePass(this.progress(pass, false));
        }
        return { ...summary, ...passRates(summary.coverage) };
      });
    return this.orderedPasses(read, saved, summarizePass);
  }
  list(read: RunView): AssessmentPass[] {
    const { run } = read;
    const saved = this.db
      .assessmentPassObservations(run.id)
      .filter((pass) => this.visible(run, pass.id))
      .map((pass) => this.progress(pass, false, read));
    return this.orderedPasses(read, saved, (pass) => pass).map((pass) => ({
      ...pass,
      ...passRates(pass.coverage),
      configuration: {},
      judgments: pass.judgments.map(
        ({
          request: _request,
          response: _response,
          details: _details,
          ...judgment
        }) => judgment,
      ),
    }));
  }
  private orderedPasses<T extends AssessmentPassSummary>(
    read: PassRead,
    saved: T[],
    project: (pass: AssessmentPass) => T,
  ): T[] {
    const { run } = read;
    const byId = new Map(saved.map((pass) => [pass.id, pass]));
    const missing = this.materialize(run, (id) => !byId.has(id), false, read);
    for (const pass of missing) byId.set(pass.id, project(pass));
    // Direct reads can materialize any original first. Keep those options in
    // source order and leave the remaining scores in their saved order.
    const originals: T[] = [];
    for (const source of originalSources(run)) {
      const id = `original_${source}_${run.id}`;
      const pass = byId.get(id);
      if (pass) {
        originals.push(pass);
        byId.delete(id);
      }
    }
    return [...originals, ...byId.values()];
  }
  /** Build only the requested virtual originals and published scores. */
  private materialize(
    header: RunListing,
    wanted: (passId: string) => boolean,
    details: boolean,
    read?: PassRead,
  ): AssessmentPass[] {
    const runId = header.id;
    const missing = originalSources(header).filter((source) =>
      wanted(`original_${source}_${runId}`),
    );
    const publishedIds = read?.scoreSets
      ? read.scoreSets
          .filter((score) => score.kind === "rescore" && score.published)
          .map((score) => score.id)
      : this.db.publishedRescoreIds(runId);
    const rescored = publishedIds.filter((scoreId) =>
      wanted(scorePassPrefix + scoreId),
    );
    if (!missing.length && !rescored.length) return [];
    const run = hasFrozenQuestions(header)
      ? header
      : this.db.require("run", runId);
    const terminal = ["completed", "failed", "cancelled"].includes(run.status);
    const originals: AssessmentPass[] = [];
    const evidence = this.evidence(runId, read);
    let assessments: Assessment[] = [];
    if (missing.includes("deterministic") || missing.includes("llm")) {
      // A terminal read may seal a pass. Never persist preview explanations or omit details.
      if (!terminal && !details)
        assessments =
          read?.scoreSets?.find((score) => score.kind === "original")
            ?.assessments ?? this.db.assessmentSummaries(runId);
      else if (missing.includes("llm"))
        assessments = this.evaluations.original(
          run,
          evidence.results,
        ).assessments;
      else
        assessments = this.evaluations.originalDeterministic(
          runId,
          evidence.results,
        );
    }
    const original = new Map(assessments.map((a) => [a.resultId, a]));
    const classifications = new Map(
      missing.includes("jev")
        ? (read?.jevAssessments ?? this.db.jevSummaries(runId))
            .filter((item) => item.kind === "original")
            .map((item) => [item.attemptId, item] as const)
        : [],
    );
    for (const source of missing) {
      const passId = `original_${source}_${runId}`;
      const configuration = {
        evaluator: run.manifest.evaluator,
        ...(source === "llm" ? { judge: run.manifest.judge } : {}),
        ...(source === "jev" ? { jevJudge: run.manifest.jevJudge } : {}),
      };
      let pass = this.skeleton(
        run,
        source,
        source === "deterministic"
          ? "Original deterministic"
          : source === "llm"
            ? "Original LLM judge"
            : "Original Jev",
        configuration,
        passId,
        evidence,
      );
      pass.createdAt = run.createdAt;
      const { judgments, complete } = this.originalJudgments(
        pass,
        original,
        classifications,
        details,
      );
      const ready = terminal && complete;
      pass = measurePass({
        ...pass,
        judgments,
        status: ready
          ? "completed"
          : terminal || ["paused", "halted", "interrupted"].includes(run.status)
            ? "interrupted"
            : "running",
        ...(terminal ? { finishedAt: run.updatedAt } : {}),
      });
      if (ready) this.db.insert("assessmentPass", pass);
      originals.push(pass);
    }
    for (const scoreId of rescored) {
      const scores = this.db.require("scoreSet", scoreId);
      const snapshot = scoreSnapshot(scores);
      const pass = this.skeleton(
        run,
        "deterministic",
        `${scores.evaluator.name} (revision ${scores.evaluator.number})`,
        { evaluator: scores.evaluator, referenceBank: scores.referenceBank },
        scorePassPrefix + scoreId,
        evidence,
        snapshot,
      );
      const published = measurePass({
        ...pass,
        createdAt: scores.createdAt,
        finishedAt: scores.createdAt,
        status: "completed",
        judgments: pass.judgments.map((j) => {
          const assessment = snapshot.get(j.resultId);
          if (
            !assessment ||
            (j.status === "excluded" &&
              assessment.deterministic.status !== "unscorable")
          )
            return j;
          return deterministicJudgment(j, assessment.deterministic);
        }),
      });
      this.db.insert("assessmentPass", published);
      originals.push(published);
    }
    return originals;
  }
  private jevJudgment(
    j: PassJudgment,
    record: JevAssessmentRecord | JevAssessmentSummary,
  ): PassJudgment {
    const verdict = jevAnswerVerdict(record);
    return {
      ...j,
      jevAssessmentId: record.id,
      ...("evidence" in record &&
      record.checks?.reference?.choice === "suspected_issue"
        ? { flaggedReferenceQuestionId: record.evidence.question.id }
        : {}),
      status:
        record.status === "error"
          ? "error"
          : verdict === true
            ? "correct"
            : verdict === false
              ? "incorrect"
              : "unjudged",
      explanation:
        record.error?.message ??
        (record.checks
          ? [
              `Answer: ${record.checks.answer.choice}.`,
              ...(record.checks.evidence
                ? [`Evidence: ${record.checks.evidence.choice}.`]
                : []),
              ...(record.checks.reference
                ? [`Reference: ${record.checks.reference.choice}.`]
                : []),
            ].join(" ")
          : "No classification returned."),
      ...(record.usage ? { usage: record.usage } : {}),
    };
  }
  forComparison(
    run: RunRecord,
    input: CommandInput<"runs.compare">,
  ): PassMetadata | undefined {
    let passId: string;
    if (input.evaluatorRevisionId) {
      const scoreId = this.db.latestPublishedScoreId(
        run.id,
        input.evaluatorRevisionId,
      );
      if (!scoreId) return undefined;
      passId =
        scoreId === originalScoreSetId(run.id)
          ? originalDeterministicId(run.id)
          : scorePassPrefix + scoreId;
    } else {
      passId = selectedPassId(run);
      if (
        input.expectedPassIds &&
        (input.expectedPassIds[run.id] ?? originalDeterministicId(run.id)) !==
          passId
      )
        throw new AppError(
          "invalid_state",
          `The saved score for ${run.name} changed. Refresh Results and check its selection before comparing again.`,
        );
    }
    // A live comparison only needs coverage. Reconcile saved legacy judgments before comparing policy.
    return (
      this.db.sealedPassMetadata(run.id, passId) ??
      this.read(run.id, passId, run)
    );
  }
  private read(
    runId: string,
    passId: string,
    comparisonRun?: RunRecord,
  ): AssessmentPass {
    const saved = this.db.get("assessmentPass", passId);
    const pass =
      saved?.runId === runId
        ? this.progress(saved, true)
        : !saved
          ? this.materialize(
              comparisonRun ?? this.db.require("run", runId),
              (id) => id === passId,
              !comparisonRun,
            )[0]
          : undefined;
    if (!pass)
      throw new AppError(
        "not_found",
        "This assessment pass does not belong to the run.",
      );
    return { ...pass, ...passRates(pass.coverage) };
  }
  private readParent(runId: string, passId: string): AssessmentPass {
    const pass = this.read(runId, passId);
    // Older originals sometimes excluded a slot after the judge ran.
    // Carry the evidence into derivatives, keeping Jev records linked by ID.
    if (
      (pass.source !== "llm" && pass.source !== "jev") ||
      pass.id !== `original_${pass.source}_${runId}`
    )
      return pass;
    return {
      ...pass,
      judgments: pass.judgments.map((j) => {
        if (j.status !== "excluded" || !j.attemptId) return j;
        if (pass.source === "llm") {
          const assessment = this.db
            .list("assessment", { resultId: j.resultId })
            .find((item) => item.attemptId === j.attemptId);
          return assessment
            ? {
                ...llmJudgment(j, assessment),
                status: j.status,
                explanation: j.explanation,
              }
            : j;
        }
        if (j.jevAssessmentId) return j;
        const original = this.db
          .list("jevAssessment", { resultId: j.resultId })
          .find(
            (item) =>
              item.kind === "original" && item.attemptId === j.attemptId,
          );
        return original
          ? { ...j, jevAssessmentId: original.id, usage: original.usage }
          : j;
      }),
    };
  }
  get(runId: string, passId: string): AssessmentPass {
    const pass = this.readParent(runId, passId);
    return {
      ...pass,
      judgments: pass.judgments.map((j) => {
        if (!j.jevAssessmentId) return j;
        const record = this.db.get("jevAssessment", j.jevAssessmentId);
        return record
          ? {
              ...j,
              ...(record.request !== undefined
                ? { request: record.request }
                : {}),
              ...(record.response !== undefined
                ? { response: record.response }
                : {}),
              ...(record.attempts !== undefined
                ? { attempts: record.attempts }
                : {}),
              ...(record.contextWindow
                ? { contextWindow: record.contextWindow }
                : {}),
              ...(record.requestId ? { requestId: record.requestId } : {}),
              ...(record.usageReports
                ? { usageReports: record.usageReports }
                : {}),
              ...(record.error
                ? {
                    error: {
                      ...record.error,
                      ...(record.httpStatus
                        ? { httpStatus: record.httpStatus }
                        : {}),
                    },
                  }
                : {}),
              evidenceHash: record.attemptEvidenceHash,
            }
          : j;
      }),
    };
  }
  snapshot(runId: string, passId: string, purpose?: "finding"): AssessmentPass {
    return this.snapshotParent(this.readParent(runId, passId), purpose);
  }
  private snapshotParent(
    pass: AssessmentPass,
    purpose?: "finding",
  ): AssessmentPass {
    const saved = this.db.passStatus(pass.runId, pass.id);
    if (saved && saved !== "running") return pass;
    if (
      saved ||
      pass.judgments.some(
        (j) =>
          j.jevAssessmentId &&
          this.db.require("jevAssessment", j.jevAssessmentId).status ===
            "pending",
      )
    )
      throw new AppError(
        "invalid_state",
        "Wait for this assessment to finish before linking its evidence.",
      );
    const snapshotId =
      purpose === "finding" ? findingSnapshotPrefix + digest(pass) : id("pass");
    if (purpose === "finding") {
      const existing = this.db.get("assessmentPass", snapshotId);
      if (existing) return existing;
    }
    return this.db.insert(
      "assessmentPass",
      measurePass({
        ...pass,
        id: snapshotId,
        name: `${pass.name} snapshot`,
        status: pass.status === "running" ? "interrupted" : pass.status,
        finishedAt: now(),
        judgments:
          purpose === "finding" ? findingJudgments(pass) : pass.judgments,
      }),
    );
  }
  reprojectJev(input: {
    runId: string;
    passId: string;
    name: string;
  }): AssessmentPass {
    return this.db.transaction(() => {
      const source = this.readParent(input.runId, input.passId);
      if (source.source !== "jev" || source.judgments.some((j) => j.review))
        throw new AppError(
          "invalid_input",
          "Only an unreviewed Jev assessment can be reprojected.",
        );
      if (source.status !== "completed")
        throw new AppError(
          "invalid_input",
          "Wait for a completed Jev assessment before reprojecting it.",
        );
      const passId = `pass_reproject_${digest({
        parentPassId: source.id,
        name: input.name,
        policyVersion: 2,
      }).slice(0, 24)}`;
      const existing = this.db.get("assessmentPass", passId);
      if (existing) return existing;
      const judgments = source.judgments.map((judgment) => {
        if (!judgment.jevAssessmentId) return judgment;
        const record = this.db.get("jevAssessment", judgment.jevAssessmentId);
        if (
          !record ||
          record.runId !== input.runId ||
          record.resultId !== judgment.resultId ||
          record.attemptId !== judgment.attemptId
        )
          throw new AppError(
            "evidence_integrity",
            "A saved Jev classification is missing or does not match its question attempt.",
          );
        if (judgment.status === "excluded") return judgment;
        const { request: _request, response: _response, ...saved } = judgment;
        return this.jevJudgment(saved, record);
      });
      const timestamp = now();
      return this.db.insert(
        "assessmentPass",
        measurePass({
          ...source,
          id: passId,
          parentPassId: source.id,
          name: input.name,
          createdAt: timestamp,
          finishedAt: timestamp,
          judgments,
        }),
      );
    });
  }
  select(runId: string, passId: string): { selectedAssessmentPassId: string } {
    const run = this.db.require("run", runId);
    if (
      !this.db.passStatus(runId, passId) &&
      !this.materialize(run, (id) => id === passId, false).length
    )
      throw new AppError(
        "not_found",
        "This assessment does not belong to the run.",
      );
    this.db.update("run", {
      ...run,
      selectedAssessmentPassId: passId,
    });
    this.pendingSelections.delete(runId);
    return { selectedAssessmentPassId: passId };
  }
  // Keep request order while newer scores are unresolved. An explicit choice
  // clears the whole list, so no earlier request can replace it.
  private readonly pendingSelections = new Map<string, { passId?: string }[]>();
  private async scoringIntent(
    runId: string,
    score: () => Promise<AssessmentPass>,
  ): Promise<AssessmentPass> {
    const pending = this.pendingSelections.get(runId) ?? [];
    const intent: { passId?: string } = {};
    pending.push(intent);
    this.pendingSelections.set(runId, pending);
    try {
      const pass = await score();
      intent.passId = pass.id;
      return pass;
    } finally {
      if (this.pendingSelections.get(runId) === pending) {
        if (!intent.passId) pending.splice(pending.indexOf(intent), 1);
        const latest = pending.at(-1);
        if (!latest) this.pendingSelections.delete(runId);
        else if (latest.passId) this.select(runId, latest.passId);
      }
    }
  }
  // A second request can arrive while the first resolves the judge, before
  // the pass and its durable receipt exist. Only the first owns selection.
  private readonly submissions = new Map<
    string,
    { hash: string; result: Promise<AssessmentPass> }
  >();
  private async submit(
    operation: "runs.assess" | "runs.retry-assessment",
    input: CommandInput<typeof operation>,
    start: (receipt?: AssessmentReceipt) => Promise<AssessmentPass>,
  ): Promise<AssessmentPass> {
    if (!input.idempotencyKey) return this.scoringIntent(input.runId, start);
    const key = `${operation}:${input.idempotencyKey}`;
    const hash = digest(input);
    const existing = this.db.idempotent(key, hash);
    if (existing) return this.get(input.runId, existing.id);
    const pending = this.submissions.get(key);
    if (pending) {
      if (pending.hash !== hash)
        throw new AppError(
          "idempotency_conflict",
          "This idempotency key was already used with different input.",
        );
      return pending.result;
    }
    const result = this.scoringIntent(input.runId, () => start({ key, hash }));
    this.submissions.set(key, { hash, result });
    try {
      return await result;
    } finally {
      this.submissions.delete(key);
    }
  }
  private startPass(
    signal: AbortSignal,
    receipt: AssessmentReceipt | undefined,
    build: () => AssessmentPass,
  ) {
    const pass = this.db.transaction(() => {
      const created = this.db.insert("assessmentPass", build());
      if (receipt)
        this.db.remember(
          receipt.key,
          receipt.hash,
          "assessmentPass",
          created.id,
        );
      return created;
    });
    return this.evaluate(pass, signal);
  }
  create(
    input: CommandInput<"runs.assess">,
    signal: AbortSignal,
  ): Promise<AssessmentPass> {
    return this.submit("runs.assess", input, (receipt) =>
      this.createPass(input, signal, receipt),
    );
  }
  private async createPass(
    input: CommandInput<"runs.assess">,
    signal: AbortSignal,
    receipt?: AssessmentReceipt,
  ): Promise<AssessmentPass> {
    const run = this.db.require("run", input.runId);
    const bank = this.db.require("bank", run.manifest.bank.bankId);
    const evaluator =
      input.evaluatorRevisionId === undefined
        ? run.manifest.evaluator
        : this.db.require("evaluator", input.evaluatorRevisionId);
    if (evaluator.bankId !== bank.id)
      throw new AppError(
        "incompatible_basis",
        "The evaluator belongs to another bank.",
      );
    const referenceBank = this.evaluations.referenceBasis(
      run,
      input.bankRevisionId,
    );
    const evidence = this.evidence(run.id);
    await this.evaluations.validateSavedPolicies(
      run,
      evaluator,
      referenceBank,
      input.source,
      evidence.results,
    );
    const configuration: AssessmentPass["configuration"] = {
      evaluator,
      ...(referenceBank ? { referenceBank } : {}),
    };
    if (input.source === "llm") {
      const judge = judgeSchema.parse(input.judge ?? run.manifest.judge);
      if (!judge.enabled)
        throw new AppError(
          "invalid_input",
          "Select an enabled LLM judge to assess saved answers.",
        );
      configuration.judge = await resolveJudge(this.runtime, judge);
    }
    if (input.source === "jev") {
      configuration.jevJudge = input.jevJudge
        ? await this.jev.resolve(
            bank.id,
            jevJudgeSelectionSchema.parse(input.jevJudge),
          )
        : run.manifest.jevJudge;
      if (!configuration.jevJudge)
        throw new AppError(
          "invalid_input",
          "Select a Jev profile and connection.",
        );
    }
    return this.startPass(signal, receipt, () =>
      this.skeleton(
        run,
        input.source,
        input.name,
        configuration,
        id("pass"),
        evidence,
      ),
    );
  }
  retry(
    input: CommandInput<"runs.retry-assessment">,
    signal: AbortSignal,
  ): Promise<AssessmentPass> {
    return this.submit("runs.retry-assessment", input, (receipt) =>
      this.retryPass(input, signal, receipt),
    );
  }
  private async retryPass(
    input: CommandInput<"runs.retry-assessment">,
    signal: AbortSignal,
    receipt?: AssessmentReceipt,
  ): Promise<AssessmentPass> {
    const parent = this.readParent(input.runId, input.passId);
    if (parent.status === "running")
      throw new AppError(
        "invalid_state",
        "Wait for the current assessment to finish.",
      );
    if (parent.source === "human")
      throw new AppError(
        "invalid_input",
        "Retry the computed parent assessment before deriving a human review.",
      );
    const retryIds = new Set(
      parent.judgments.filter(needsJudgment).map((j) => j.resultId),
    );
    if (!retryIds.size)
      throw new AppError(
        "invalid_state",
        parent.retryUnavailableReason ??
          "This pass has no failed judgments to retry.",
      );
    const run = this.db.require("run", input.runId);
    await this.evaluations.validateSavedPolicies(
      run,
      parent.configuration.evaluator ?? run.manifest.evaluator,
      parent.configuration.referenceBank,
      parent.source,
      this.db
        .list("result", { runId: run.id })
        .filter((result) => retryIds.has(result.id)),
    );
    return this.startPass(signal, receipt, () => {
      const snapshot = this.snapshotParent(parent);
      return {
        ...snapshot,
        id: id("pass"),
        name: input.name ?? `${parent.name} retry`,
        parentPassId: snapshot.id,
        status: "running",
        createdAt: now(),
        finishedAt: undefined,
      };
    });
  }
  private async evaluate(
    initial: AssessmentPass,
    signal: AbortSignal,
  ): Promise<AssessmentPass> {
    let pass = { ...initial, judgments: [...initial.judgments] };
    const run = this.db.require("run", pass.runId);
    for (let index = 0; index < pass.judgments.length; index++) {
      let judgment = pass.judgments[index]!;
      if (!judgment.attemptId || !needsJudgment(judgment)) continue;
      if (signal.aborted) break;
      const attemptId = judgment.attemptId;
      judgment = {
        resultId: judgment.resultId,
        attemptId,
        ...(judgment.evidenceHash
          ? { evidenceHash: judgment.evidenceHash }
          : {}),
        status: "unjudged",
        explanation: "Assessment pending.",
      };
      const checkpoint = (value: PassJudgment) => {
        this.db.checkpointJudgment(pass.id, value);
        pass.judgments[index] = value;
        judgment = value;
      };
      let next: PassJudgment;
      const judgmentId = id("judgment");
      try {
        const attempt = this.db.require("attempt", attemptId);
        if (
          attempt.status !== "completed" ||
          !attempt.output ||
          !this.db.verifyAttemptEvidence(attempt)
        )
          throw new AppError(
            "evidence_integrity",
            "The saved answer does not match its sealed evidence.",
          );
        if (pass.source === "deterministic") {
          const result = this.db.require("result", judgment.resultId);
          const assessed = await this.evaluations.assess(
            run,
            result,
            attempt,
            pass.configuration.evaluator,
            pass.configuration.referenceBank,
          );
          next = deterministicJudgment(judgment, assessed.deterministic);
        } else if (pass.source === "jev") {
          const record = await this.jev.evaluate(
            run.id,
            attempt.id,
            pass.configuration.jevJudge!,
            "rejudge",
            true,
            signal,
            undefined,
            undefined,
            {
              evaluator: pass.configuration.evaluator!,
              referenceBank: pass.configuration.referenceBank,
            },
            (jevAssessmentId) => checkpoint({ ...judgment, jevAssessmentId }),
          );
          next = this.jevJudgment(judgment, record);
        } else {
          const result = this.db.require("result", judgment.resultId);
          const request = judgeRequest(
            run,
            pass.configuration.judge!,
            gradingQuestion(
              run,
              result.questionId,
              pass.configuration.referenceBank,
            ),
            attempt.output,
          );
          const artifactDirectory = join(
            this.directory,
            "runs",
            run.id,
            "assessments",
            pass.id,
            attempt.id,
          );
          await mkdir(artifactDirectory, { recursive: true, mode: 0o700 });
          signal.throwIfAborted();
          checkpoint({
            ...judgment,
            request: jsonSchema.parse(request),
            judgmentId,
          });
          const outcome = await invokeJudge(
            this.runtime,
            this.db,
            { runId: run.id, attemptId, passId: pass.id },
            {
              ...request,
              artifactDirectory,
              timeoutMs: run.manifest.limits.timeoutMs,
              signal,
            },
          );
          next = llmJudgment(judgment, outcome);
        }
      } catch (error) {
        next = {
          ...judgment,
          status: "error",
          ...(error instanceof AppError && error.code === "unsupported_evidence"
            ? { reason: error.code }
            : {}),
          explanation: errorMessage(error),
        };
      }
      checkpoint(next);
    }
    pass = signal.aborted
      ? this.interrupted(initial, pass)
      : measurePass({
          ...pass,
          status: "completed",
          finishedAt: now(),
        });
    this.seal(initial, pass);
    return pass;
  }
  review(input: CommandInput<"runs.review-assessment">): AssessmentPass {
    let parent = this.readParent(input.runId, input.parentPassId);
    if (
      input.expectedParentVersion &&
      input.expectedParentVersion !== reviewVersion(parent)
    )
      throw new AppError(
        "invalid_state",
        "The original score changed. Review the updated score before saving your edits.",
      );
    if (parent.status === "running")
      throw new AppError(
        "invalid_state",
        "Wait for this assessment to finish before saving a human review.",
      );
    if (
      new Set(input.overrides.map((o) => o.resultId)).size !==
      input.overrides.length
    )
      throw new AppError("invalid_input", "Review each result at most once.");
    const judgments = structuredClone(parent.judgments);
    const byResult = new Map(judgments.map((j) => [j.resultId, j]));
    let overridden = 0;
    for (const override of input.overrides) {
      if (override.exclude && override.verdict !== null)
        throw new AppError(
          "invalid_input",
          "Set verdict to null when excluding a result.",
        );
      const judgment = byResult.get(override.resultId);
      if (!judgment)
        throw new AppError(
          "invalid_input",
          "The reviewed result does not belong to this assessment.",
        );
      const result =
        override.verdict === null
          ? undefined
          : this.db.require("result", override.resultId);
      const failedVerdict =
        override.verdict === false && result?.status === "failed";
      if (!override.note?.trim())
        throw new AppError(
          "invalid_input",
          failedVerdict
            ? "Explain why this unanswered execution counts as incorrect."
            : override.exclude
              ? "Explain why this result is excluded."
              : "Provide a reason or note for every reviewed result.",
        );
      if (
        result &&
        (result.runId !== input.runId ||
          (!failedVerdict &&
            (result.status !== "completed" ||
              !judgment.attemptId ||
              judgment.attemptId !== result.completedAttemptId)))
      )
        throw new AppError(
          "evidence_unavailable",
          "Only a completed execution with a sealed answer can receive this verdict. A failed execution can be marked incorrect with a reason.",
        );
      const previousStatus = judgment.status;
      if (override.exclude) judgment.status = "excluded";
      else if (override.verdict !== null)
        judgment.status = override.verdict ? "correct" : "incorrect";
      if (judgment.status !== previousStatus) overridden++;
      judgment.review = {
        reviewer: input.reviewer ?? "Local reviewer",
        note: override.note,
        previousStatus,
        createdAt: now(),
      };
      judgment.explanation = override.note;
    }
    parent = this.snapshotParent(parent);
    const excludedResultIds = judgments
      .filter((j) => j.status === "excluded")
      .map((j) => j.resultId);
    const pass = measurePass({
      ...parent,
      id: id("pass"),
      name: input.name,
      source: "human",
      parentPassId: parent.id,
      status: "completed",
      createdAt: now(),
      finishedAt: now(),
      judgments,
      coverage: {
        ...parent.coverage,
        reviewed: input.overrides.length,
        overridden,
      },
      basis: {
        ...parent.basis,
        eligibleResultIds: judgments
          .filter((j) => j.status !== "excluded")
          .map((j) => j.resultId),
        excludedResultIds,
      },
    });
    this.db.insert("assessmentPass", pass);
    this.select(input.runId, pass.id);
    return pass;
  }
}
