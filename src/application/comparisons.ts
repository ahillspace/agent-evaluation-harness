import { judgeEvidenceRequirement } from "../contracts/answer-only-judge.js";
import { countRepetitions } from "../contracts/run-metrics.js";
import type {
  CommandInput,
  PassJudgment,
  RunComparison,
} from "../contracts.js";
import { savedTarget } from "../contracts/targets.js";
import { digest } from "../domain/identity.js";
import { jevAnswerVerdict } from "../domain/jev-answer.js";
import type { Database } from "../storage/database.js";
import {
  type AssessmentPassService,
  linkedScoreSetId,
  summarizePass,
} from "./assessment-passes.js";
import { comparisonQuestions } from "./grading-questions.js";
import { judgeObservationLevel } from "./llm-judge.js";
import { runPerformance } from "./performance.js";
import type { RunService } from "./runs.js";

function comparisonJudgment(j: PassJudgment) {
  const { request, response } = j;
  const level =
    request && typeof request === "object" && "observationLevel" in request
      ? request.observationLevel
      : undefined;
  return {
    resultId: j.resultId,
    attemptId: j.attemptId,
    status: j.status,
    jevAssessmentId: j.jevAssessmentId,
    hasJudgeEvidence: request !== undefined || response !== undefined,
    observationLevel:
      level === "answer-only" || level === "internal-activity"
        ? level
        : undefined,
  } as const;
}

export function compareRuns(
  input: CommandInput<"runs.compare">,
  db: Database,
  runs: RunService,
  passes: AssessmentPassService,
): RunComparison {
  const warnings = new Set<string>();
  const fingerprints = new Set<string>();
  const rows = input.runIds.map((runId) => {
    const run = db.require("run", runId);
    const pass = passes.forComparison(run, input);
    const evidence = input.evaluatorRevisionId ? undefined : runs.evidence(run);
    const results = evidence?.results ?? db.list("result", { runId });
    const target = savedTarget(run.manifest);
    const row = {
      runId,
      name: run.name,
      target,
      status: run.status,
      model: target.kind === "managed" ? target.agent.model : null,
      harness: target.kind === "managed" ? target.agent.harness : null,
      completed: results.filter((r) => r.status === "completed").length,
      failed: results.filter((r) => r.status === "failed").length,
      total: results.length,
      repetitions: countRepetitions(results),
    };
    if (run.status !== "completed" || (pass && pass.status !== "completed"))
      warnings.add("Some selected runs or assessments are incomplete.");
    const questions = comparisonQuestions(
      run,
      results,
      pass?.configuration.referenceBank,
    );
    const slots = (ids?: string[]) => {
      const selected = ids && new Set(ids);
      return results
        .filter((r) => !selected || selected.has(r.id))
        .map((r) => `${r.questionId}:${r.repetition}`)
        .sort();
    };
    if (!pass) {
      warnings.add(
        "The selected evaluator revision has not been scored and published for every run.",
      );
      return {
        ...row,
        bankRevisionId: run.manifest.bank.id,
        questionDigest: digest({ questions, slots: slots() }),
        evaluatorRevisionId: null,
        scoreSetId: null,
        accuracy: null,
        graded: 0,
        unscorable: 0,
      };
    }
    const { coverage, basis, configuration } = pass;
    const eligible = new Set(basis.eligibleResultIds);
    const completedEligible = results.filter(
      (result) => result.status === "completed" && eligible.has(result.id),
    ).length;
    if (coverage.eligible === 0)
      warnings.add(
        "No eligible question slots remain under the selected assessment policy.",
      );
    else if (
      !configuration.judge &&
      !configuration.jevJudge &&
      coverage.judged !== coverage.eligible
    )
      warnings.add(
        "Some runs have missing answers or unavailable deterministic assessments.",
      );
    else if (coverage.answered < completedEligible)
      warnings.add(
        "Some selected scores omit eligible answers recorded later.",
      );
    const questionDigest = digest({
      questions,
      eligible: slots(basis.eligibleResultIds),
      excluded: slots(basis.excludedResultIds),
    });
    const { evaluator, judge, jevJudge } = configuration;
    let answerOnlySlots: string[] | undefined;
    let withheldBinaryGrade = false;
    if (pass.status === "completed" && (judge || jevJudge)) {
      // Recovered coverage and judge policy must use the same judgments.
      const judgments = pass.judgments
        ? pass.judgments
            .filter((j) => j.status !== "excluded")
            .map(comparisonJudgment)
        : db.comparisonJudgments(runId, pass.id);
      if (judge) {
        // A human can restore an excluded answer without any judge call.
        const judged = judgments.filter((j) => j.hasJudgeEvidence);
        // Older requests omitted the level that selects the abstention instruction.
        const scopes = judged.some((j) => j.attemptId && !j.observationLevel)
          ? db.attemptEvidenceScopes(runId)
          : undefined;
        answerOnlySlots = slots(
          judged
            .filter((j) => {
              if (!j.attemptId) return false;
              const scope =
                j.observationLevel ?? scopes?.get(j.attemptId)?.scope;
              return judgeObservationLevel(run, scope) === "answer-only";
            })
            .map((j) => j.resultId),
        );
      }
      if (jevJudge) {
        const linked = new Map(evidence?.jevAssessments?.map((a) => [a.id, a]));
        withheldBinaryGrade = judgments.some(
          (j) =>
            j.status === "unjudged" &&
            j.jevAssessmentId &&
            jevAnswerVerdict(linked.get(j.jevAssessmentId)) !== undefined,
        );
      }
    }
    fingerprints.add(
      digest({
        source: pass.source,
        settings: {
          // LLM requests use the frozen question. The evaluator only selects eligible slots.
          evaluator: judge ? undefined : evaluator?.settings,
          judge: judge && {
            ...judge,
            evidenceRequirement: judgeEvidenceRequirement(judge),
          },
          answerOnlySlots,
          withheldBinaryGrade,
          jev: jevJudge
            ? { model: jevJudge.model, settings: jevJudge.profile.settings }
            : undefined,
        },
        questionDigest,
      }),
    );
    const summary = summarizePass(pass);
    return {
      ...row,
      questionDigest,
      bankRevisionId: basis.bankRevisionId,
      evaluatorRevisionId: basis.evaluatorRevisionId,
      scoreSetId: linkedScoreSetId(pass),
      accuracy: summary.accuracy,
      graded: coverage.judged,
      unscorable: coverage.excluded,
      ...(evidence
        ? { assessmentPass: summary, performance: runPerformance(db, evidence) }
        : {}),
    };
  });
  if (fingerprints.size > 1)
    warnings.add(
      "Selected assessment sources, settings, judge policies, reference answers, or eligible question slots differ.",
    );
  return { rows, warnings: [...warnings], comparable: warnings.size === 0 };
}
