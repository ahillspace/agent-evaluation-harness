import { setTimeout as wait } from "node:timers/promises";
import {
  automaticRetryDelay,
  classifyExecutionFailure,
} from "../domain/execution-retry.js";
import { publicEvaluationGuidance } from "../contracts/evaluation-guidance.js";
import { mkdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  targetOutputSchema,
  type AgentConfig,
  type AttemptRecord,
  type AttemptSummary,
  type TargetOutput,
  type TargetConfig,
  type Control,
  type Json,
  type LaunchInput,
  type ResultRecord,
  type RunRecord,
  type RuntimePort,
  type RunView,
  type AttemptDetail,
  type FrozenJevJudge,
  type CommandInput,
  publicQuestionSchema,
  jsonSchema,
} from "../contracts.js";
import { AppError, errorMessage } from "../domain/errors.js";
import { isCleanupAdmissionError } from "../contracts/execution-failure.js";
import { digest, id, now } from "../domain/identity.js";
import {
  allowedActions,
  controlTransition,
  isTerminal,
} from "../domain/lifecycle.js";
import { Database, type RunListing } from "../storage/database.js";
import { EvaluationService } from "./evaluations.js";
import { validateLaunchPolicies } from "./calibration.js";
import { managedAnswerGuidance } from "./managed-answer.js";
import {
  checkResearchBudget,
  researchJudgeAdmission,
} from "./research-budget.js";
import { JevService } from "./jev.js";
import {
  savedTarget,
  managedAgent,
  transportSummarySchema,
} from "../contracts/targets.js";
import { UsageProjection } from "./usage-projection.js";
import { RunRetries } from "./run-retries.js";
import { stopAndDrain } from "./job-shutdown.js";
import { TargetInvocations } from "./target-invocations.js";
import { remainingResearchMs } from "../domain/research-budget.js";
import {
  judgeExcluded,
  validateTargetEvidence,
} from "./evidence-requirements.js";
import { judgeRequest, invokeJudge, resolveJudge } from "./llm-judge.js";

const cleanupWarning =
  "Target resource cleanup is unresolved. Restart the engine to recover before starting more work.";

function reportedCompletion(
  error: unknown,
): "not-dispatched" | "unknown" | undefined {
  if (error && typeof error === "object" && "remoteCompletion" in error) {
    const value = error.remoteCompletion;
    if (value === "not-dispatched" || value === "unknown") return value;
  }
}

function requiresResumeAcknowledgment(
  results: ResultRecord[],
  attempts: AttemptSummary[],
): boolean {
  const interrupted = new Set(
    results.filter((r) => r.status === "interrupted").map((r) => r.id),
  );
  return attempts.some(
    (attempt) =>
      interrupted.has(attempt.resultId) &&
      attempt.status === "interrupted" &&
      (attempt.remoteCompletion === "unknown" ||
        attempt.remoteCompletion === "observed"),
  );
}

/** Shared by the projections of one synchronous read, never cached across commands. */
export type RunEvidence<R extends RunListing = RunRecord> = Pick<
  RunView,
  "results" | "attempts" | "jevAssessments"
> & { run: R };

function sampleDirectory(directory: string, attemptId: string) {
  return join(directory, "artifacts", "samples", attemptId);
}

export async function samplePublished(directory: string, attemptId: string) {
  const file = join(sampleDirectory(directory, attemptId), "sample.json");
  try {
    return (await stat(file)).isFile();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

export class RunService {
  private readonly jobs = new Map<string, Promise<void>>();
  private readonly controllers = new Map<
    string,
    Map<string, AbortController>
  >();
  private closing = false;
  private readonly admissions = new Map<string, AbortController>();
  private readonly admissionLimits = new Map<string, number>();
  private readonly executingCounts = new Map<string, number>();
  private readonly admissionWaiters = new Map<string, Set<() => void>>();
  private readonly invocations: TargetInvocations;
  private readonly retries: RunRetries;
  constructor(
    private readonly db: Database,
    private readonly runtime: RuntimePort,
    private readonly evaluation: EvaluationService,
    private readonly directory: string,
    private readonly jev: JevService,
    private readonly usage = new UsageProjection(
      db,
      runtime.normalizeRecordedUsage?.bind(runtime),
    ),
  ) {
    this.invocations = new TargetInvocations(directory, runtime);
    this.retries = new RunRetries(
      db,
      runtime,
      (runId) => this.jobs.has(runId),
      (kind) => this.targetAdmissionError(kind),
    );
  }
  cleanupBlockedFor(kind: TargetConfig["kind"]): boolean {
    return (
      this.invocations.isCleanupBlocked() ||
      (kind === "managed" && this.runtime.localCleanupBlocked === true)
    );
  }
  private targetAdmissionError(
    kind: TargetConfig["kind"],
  ): AppError | undefined {
    if (this.closing)
      return new AppError("unavailable", "The engine is shutting down.");
    return this.cleanupBlockedFor(kind)
      ? new AppError("cleanup_failed", cleanupWarning)
      : undefined;
  }
  requireTargetAdmission(kind: TargetConfig["kind"]): void {
    const error = this.targetAdmissionError(kind);
    if (error) throw error;
  }
  async recover(): Promise<void> {
    await this.invocations.recover(this.db);
    this.db.transaction(() => {
      for (const attempt of this.db.list("attempt", { status: "running" }))
        this.db.update("attempt", {
          ...attempt,
          status: "interrupted",
          finishedAt: now(),
          error: "The engine stopped before this attempt completed.",
        });
      for (const result of this.db.list("result", { status: "running" }))
        this.db.update("result", { ...result, status: "interrupted" });
      for (const run of this.db.list("run", {
        status: [
          "queued",
          "running",
          "pausing",
          "halting",
          "cancelling",
          "halted",
        ],
      })) {
        if (run.status === "halted" && !run.cleanupPending) continue;
        const status =
          run.intent === "cancel"
            ? "cancelled"
            : run.intent === "pause"
              ? "paused"
              : "halted";
        this.db.update("run", {
          ...run,
          ...(run.cleanupPending
            ? { cleanupPending: undefined, error: undefined }
            : {}),
          status,
          intent:
            run.intent === "cancel"
              ? "cancel"
              : run.intent === "pause"
                ? "pause"
                : "halt",
          updatedAt: now(),
        });
        this.db.append({
          runId: run.id,
          type: "run.recovered",
          message: run.cleanupPending
            ? "Target cleanup recovered. The saved answers are preserved."
            : "Recovered saved work after an engine interruption.",
        });
      }
    });
  }
  async launch(input: LaunchInput): Promise<RunView> {
    if (this.closing)
      throw new AppError("unavailable", "The engine is shutting down.");
    const requestHash = digest(input);
    const key = input.idempotencyKey
      ? `run:${input.idempotencyKey}`
      : undefined;
    if (key) {
      const existing = this.db.idempotent(key, requestHash, input);
      if (existing) return this.view(existing.id);
    }
    const prepared = await this.prepareLaunch(input);
    const target = savedTarget(prepared.manifest);
    const publish = () =>
      this.db.transaction(() => {
        if (key) {
          const existing = this.db.idempotent(key, requestHash, input);
          if (existing) return this.db.require("run", existing.id);
        }
        const record = this.insertPrepared(prepared);
        if (key) this.db.remember(key, requestHash, "run", record.id);
        return record;
      });
    const run =
      target.kind === "external"
        ? await this.runtime.externalTargets.withCredential(target, publish)
        : publish();
    if (run.id === prepared.id) this.schedule(run.id);
    return this.view(run.id);
  }
  async prepareLaunch(
    input: LaunchInput,
    researchSessionId?: string,
    frozenJevJudge?: FrozenJevJudge,
  ): Promise<RunRecord> {
    this.requireTargetAdmission(input.target.kind);
    const bank = this.db.require("bankRevision", input.bankRevisionId);
    const catalogBank = this.db.require("bank", bank.bankId);
    const evaluator = this.db.require(
      "evaluator",
      input.evaluatorRevisionId ?? catalogBank.activeEvaluatorRevisionId,
    );
    if (evaluator.bankId !== bank.bankId)
      throw new AppError(
        "invalid_input",
        "The evaluator must belong to the selected bank.",
      );
    const questions = input.questionIds
      ? input.questionIds.map((questionId) => {
          const question = bank.questions.find((q) => q.id === questionId);
          if (!question)
            throw new AppError(
              "invalid_input",
              `Question ${questionId} does not belong to the selected bank revision.`,
            );
          return question;
        })
      : bank.questions;
    if (new Set(questions.map((q) => q.id)).size !== questions.length)
      throw new AppError(
        "invalid_input",
        "Question selection contains duplicate IDs.",
      );
    await validateLaunchPolicies(questions, evaluator.settings);
    const frozenQuestions = questions.map((question) => {
      const settings = {
        ...evaluator.settings,
        ...evaluator.settings.questionOverrides[question.id],
      };
      const { expected, ...fields } = question;
      const publicFields = publicQuestionSchema.parse({
        ...fields,
        evaluationGuidance: [
          fields.evaluationGuidance,
          publicEvaluationGuidance(settings, expected, fields.answerFormat),
          input.target.kind === "managed"
            ? managedAnswerGuidance(question, settings)
            : undefined,
        ]
          .filter(Boolean)
          .join("\n"),
      });
      return { ...publicFields, expected };
    });
    const resolvedTarget = await this.runtime.resolveTarget(input.target);
    if (
      input.target.kind === "external" &&
      (input.limits.timeoutMs < 1000 || input.limits.timeoutMs > 600_000)
    )
      throw new AppError(
        "invalid_input",
        "External request timeout must be between 1 second and 10 minutes.",
      );
    const jevJudge =
      frozenJevJudge ??
      (input.jevJudge
        ? await this.jev.resolve(bank.bankId, input.jevJudge)
        : undefined);
    const judge = await resolveJudge(this.runtime, input.judge);
    validateTargetEvidence({
      observation: resolvedTarget.capabilities.observation,
      questionIds: questions.map((question) => question.id),
      evaluator: evaluator.settings,
      judge,
    });
    const manifest = {
      bank,
      evaluator,
      schemaVersion: 2 as const,
      target: resolvedTarget.target,
      targetCapabilities: resolvedTarget.capabilities,
      questions: frozenQuestions,
      repetitions: input.repetitions,
      judge,
      ...(jevJudge ? { jevJudge } : {}),
      limits: input.limits,
      digest: "",
    };
    manifest.digest = digest(manifest);
    return {
      id: id("run"),
      name: input.name,
      createdAt: now(),
      updatedAt: now(),
      status: "queued",
      intent: "run",
      manifest,
      ...(researchSessionId ? { researchSessionId } : {}),
    };
  }
  // The caller owns the transaction, including any parent session and replay key.
  insertPrepared(record: RunRecord): RunRecord {
    this.requireTargetAdmission(savedTarget(record.manifest).kind);
    this.db.insert("run", record);
    const { questions, repetitions } = record.manifest;
    for (let repetition = 1; repetition <= repetitions; repetition++)
      for (const question of questions)
        this.db.insert("result", {
          id: id("result"),
          runId: record.id,
          questionId: question.id,
          repetition,
          status: "pending",
          attemptIds: [],
        });
    this.db.append({
      runId: record.id,
      type: "run.created",
      message: "Run saved with frozen questions, configuration, and evaluator.",
    });
    return record;
  }
  async retryFailed(
    input: CommandInput<"runs.retry-failed">,
  ): Promise<RunView> {
    if (this.closing)
      throw new AppError("unavailable", "The engine is shutting down.");
    const retry = await this.retries.create(input);
    if (retry.status === "queued") this.schedule(retry.id);
    return this.view(retry.id);
  }
  evidence<R extends RunListing>(run: R): RunEvidence<R> {
    return {
      run,
      results: this.db.list("result", { runId: run.id }),
      attempts: this.usage.attempts(run),
      jevAssessments: this.db.jevSummaries(run.id),
    };
  }
  view(runId: string, cursor = 0, includeEvents = true): RunView {
    const evidence = this.evidence(this.db.require("run", runId));
    const { run, results, attempts } = evidence;
    const events = includeEvents
      ? this.db.events({ runId }, cursor, { summary: true, limit: 200 })
      : [];
    const scoreSets = this.evaluation.summaries(run);
    const parent = run.researchSessionId
      ? this.db.researchController(run.researchSessionId)
      : undefined;
    const available = allowedActions(parent?.status ?? run.status);
    const blocked =
      available.includes("resume") &&
      this.cleanupBlockedFor(savedTarget(run.manifest).kind);
    const actions = blocked
      ? available.filter((action) => action !== "resume")
      : available;
    const retryEligibility = this.retries.eligibility(run, results, attempts);
    return {
      ...evidence,
      run: blocked && !run.error ? { ...run, error: cleanupWarning } : run,
      resumeRequiresAcknowledgment:
        actions.includes("resume") &&
        savedTarget(run.manifest).kind === "external" &&
        requiresResumeAcknowledgment(results, attempts),
      retryEligibility,
      scoreSets,
      reviews: this.db.list("review", { runId }),
      allowedActions: actions,
      controllingJob: {
        kind: parent ? "research" : "run",
        id: parent?.id ?? run.id,
        status: parent?.status ?? run.status,
        allowedActions: actions,
      },
      progress: {
        completed: results.filter((r) => r.status === "completed").length,
        failed: results.filter((r) => r.status === "failed").length,
        total: results.length,
      },
      events,
      cursor: events.at(-1)?.sequence ?? cursor,
    };
  }
  attempt(runId: string, attemptId: string): AttemptDetail {
    this.db.require("run", runId);
    const attempt = this.db.require("attempt", attemptId);
    if (attempt.runId !== runId)
      throw new AppError(
        "not_found",
        "The attempt does not belong to this run.",
      );
    const assessments = this.db.attemptAssessments(runId, attemptId);
    if (!assessments.some((item) => item.scoreSetId === `original_${runId}`)) {
      const assessment = this.db
        .list("assessment", { resultId: attempt.resultId })
        .find((item) => item.attemptId === attempt.id);
      if (assessment)
        assessments.unshift({
          scoreSetId: `original_${runId}`,
          evaluator: this.db.require("run", runId).manifest.evaluator,
          assessment,
        });
    }
    const { adapterCheckpoint: _checkpoint, ...publicAttempt } = attempt;
    const scope = { runId, attemptId };
    const limit = 5000;
    const events = this.db.events(scope, 0, { limit });
    const cursor = events.at(-1)?.sequence;
    const hasMore =
      events.length === limit &&
      this.db.events(scope, cursor, { limit: 1, summary: true }).length > 0;
    return {
      attempt: publicAttempt,
      jevAssessments: this.db
        .jevSummaries(runId)
        .filter((value) => value.attemptId === attemptId),
      events,
      ...(hasMore ? { nextEventCursor: cursor } : {}),
      assessments,
    };
  }
  control(
    runId: string,
    action: Control,
    acknowledgeDuplicateWork = false,
  ): RunView {
    const run = this.db.require("run", runId);
    const transition = controlTransition(run.status, action);
    if (transition.status === run.status) return this.view(runId);
    if (action === "resume")
      this.requireTargetAdmission(savedTarget(run.manifest).kind);
    if (
      action === "resume" &&
      !acknowledgeDuplicateWork &&
      savedTarget(run.manifest).kind === "external" &&
      requiresResumeAcknowledgment(
        this.db.list("result", { runId, status: "interrupted" }),
        this.db.attemptSummaries(runId),
      )
    )
      throw new AppError(
        "duplicate_work_acknowledgment_required",
        "The external agent may still be running. Acknowledge possible duplicate remote work before resuming.",
      );
    this.db.transaction(() => {
      this.db.update("run", {
        ...run,
        ...transition,
        ...(action === "resume" ? { error: undefined } : {}),
        updatedAt: now(),
      });
      this.db.append({
        runId,
        type: "run.control.requested",
        message: `${action[0]!.toUpperCase()}${action.slice(1)} requested.`,
        data: { action },
      });
    });
    // Give waiters a distinct pre-dispatch reason before interrupting active work.
    if (action !== "resume") {
      const reason =
        action === "pause"
          ? "Paused before target admission."
          : "Stopped before target admission.";
      this.admissions.get(runId)?.abort(new AppError("interrupted", reason));
    }
    if (action === "halt" || action === "cancel")
      for (const controller of this.controllers.get(runId)?.values() ?? [])
        controller.abort(new Error(action));
    if (action === "resume") this.schedule(runId);
    else if (!this.jobs.has(runId)) this.settleIntent(runId);
    return this.view(runId);
  }
  schedule(runId: string): void {
    if (this.jobs.has(runId)) return;
    // An asynchronous launch may have published just before shutdown began.
    if (this.closing) {
      if (this.db.require("run", runId).status === "queued")
        this.control(runId, "halt");
      return;
    }
    const job = this.drive(runId)
      .catch((error: unknown) => {
        const run = this.db.require("run", runId);
        // An operator can cancel a fatal halt while a sibling is still draining.
        if (run.status === "cancelling") return this.settleIntent(runId);
        this.db.update("run", {
          ...run,
          status: "failed",
          cleanupPending: undefined,
          error: errorMessage(error),
          updatedAt: now(),
        });
        this.db.append({
          runId,
          type: "run.failed",
          message: errorMessage(error),
        });
      })
      .finally(() => {
        this.jobs.delete(runId);
        this.admissions.delete(runId);
        this.controllers.delete(runId);
        this.admissionLimits.delete(runId);
        this.executingCounts.delete(runId);
        this.admissionWaiters.delete(runId);
      });
    this.jobs.set(runId, job);
  }
  private async drive(runId: string): Promise<void> {
    const run = this.db.require("run", runId);
    if (isTerminal(run.status) || run.intent !== "run")
      return this.settleIntent(runId);
    this.db.update("run", { ...run, status: "running", updatedAt: now() });
    this.db.append({
      runId,
      type: "run.started",
      message: "Evaluation started.",
    });
    this.controllers.set(runId, new Map());
    this.admissions.set(runId, new AbortController());
    this.admissionLimits.set(runId, run.manifest.limits.concurrency);
    const workers = new Set<Promise<void>>();
    const failures: unknown[] = [];
    const startWorker = (index: number) => {
      const task = worker(index)
        .catch((error: unknown) => {
          failures.push(error);
        })
        .finally(() => workers.delete(task));
      workers.add(task);
    };
    const worker = async (workerIndex: number) => {
      while (!this.closing && this.db.runIntent(runId) === "run") {
        if (workerIndex >= (this.admissionLimits.get(runId) ?? 1)) break;
        const result = this.db.list("result", {
          runId,
          status: ["pending", "interrupted"],
          limit: 1,
        })[0];
        if (!result) break;
        if (this.cleanupBlockedFor(savedTarget(run.manifest).kind)) {
          this.stopForCleanup(runId);
          break;
        }
        if (this.stopForResearchBudget(run)) break;
        await this.executeResult(run, result, () => startWorker(0));
      }
    };
    for (let index = 0; index < run.manifest.limits.concurrency; index++)
      startWorker(index);
    while (workers.size) await Promise.all([...workers]);
    if (failures.length) throw failures[0];
    this.settleIntent(runId);
  }
  private stopForResearchBudget(
    run: RunRecord,
    additionalTargets = 1,
  ): boolean {
    if (!run.researchSessionId) return false;
    const session = this.db.researchBudget(run.researchSessionId);
    const reason = checkResearchBudget(
      this.db,
      this.usage,
      session,
      additionalTargets,
      run.id,
    );
    if (!reason) return false;

    // Close admissions without interrupting already admitted siblings.
    const current = this.db.require("run", run.id);
    if (current.intent === "run") {
      this.db.transaction(() => {
        this.db.update("run", {
          ...current,
          intent: "halt",
          status: "halting",
          error: `Research budget: ${reason}`,
          updatedAt: now(),
        });
        this.db.append({
          runId: run.id,
          type: "run.budget.exhausted",
          message: reason,
        });
      });
      this.admissions.get(run.id)?.abort(new AppError("interrupted", reason));
    }
    return true;
  }
  private settleIntent(runId: string): void {
    const run = this.db.require("run", runId);
    if (isTerminal(run.status)) return;
    if (run.intent === "cancel" && run.cleanupPending) return;
    const unfinished =
      this.db.list("result", {
        runId,
        status: ["pending", "running", "interrupted"],
        limit: 1,
      }).length > 0;
    const status =
      run.intent === "cancel"
        ? "cancelled"
        : run.intent === "halt"
          ? "halted"
          : run.intent === "pause"
            ? "paused"
            : unfinished
              ? "halted"
              : "completed";
    this.db.update("run", { ...run, status, updatedAt: now() });
    if (status === "completed" || status === "cancelled")
      this.evaluation.sealOriginal(runId);
    this.db.append({ runId, type: `run.${status}`, message: `Run ${status}.` });
  }
  private async acquireExecution(
    runId: string,
    resultId: string,
  ): Promise<boolean> {
    const controller = new AbortController(),
      key = `admission-${resultId}`;
    this.controllers.get(runId)!.set(key, controller);
    try {
      while (
        (this.executingCounts.get(runId) ?? 0) >=
        (this.admissionLimits.get(runId) ?? 1)
      ) {
        if (
          controller.signal.aborted ||
          this.closing ||
          this.db.runIntent(runId) !== "run"
        )
          return false;
        await new Promise<void>((resolve) => {
          const waiters =
            this.admissionWaiters.get(runId) ?? new Set<() => void>();
          const wake = () => {
            waiters.delete(wake);
            controller.signal.removeEventListener("abort", wake);
            resolve();
          };
          waiters.add(wake);
          this.admissionWaiters.set(runId, waiters);
          controller.signal.addEventListener("abort", wake, { once: true });
        });
      }
      if (
        controller.signal.aborted ||
        this.closing ||
        this.db.runIntent(runId) !== "run"
      )
        return false;
      this.executingCounts.set(
        runId,
        (this.executingCounts.get(runId) ?? 0) + 1,
      );
      return true;
    } finally {
      this.controllers.get(runId)?.delete(key);
    }
  }
  private releaseExecution(runId: string): void {
    this.executingCounts.set(
      runId,
      Math.max(0, (this.executingCounts.get(runId) ?? 1) - 1),
    );
    for (const wake of this.admissionWaiters.get(runId) ?? []) wake();
  }
  private async waitForRetry(
    runId: string,
    resultId: string,
    retry: { createdAt: string; delayMs: number },
    onRetryWaiting: () => void,
  ): Promise<boolean> {
    const elapsed = Math.max(0, Date.now() - Date.parse(retry.createdAt));
    if (elapsed >= retry.delayMs) return true;
    const controller = new AbortController();
    const signal = AbortSignal.any([
      controller.signal,
      this.admissions.get(runId)!.signal,
    ]);
    this.controllers.get(runId)!.set(resultId, controller);
    try {
      // Release the worker without recursing through other restored waits.
      queueMicrotask(onRetryWaiting);
      await wait(Math.ceil(retry.delayMs - elapsed), undefined, { signal });
      return true;
    } catch (error) {
      if (!signal.aborted) throw error;
      return false;
    } finally {
      this.controllers.get(runId)?.delete(resultId);
    }
  }
  private async executeResult(
    run: RunRecord,
    result: ResultRecord,
    onRetryWaiting: () => void,
  ): Promise<void> {
    const previous = result.attemptIds.at(-1);
    let retry =
      previous && result.status === "interrupted"
        ? this.db.retryWait(previous)
        : undefined;
    this.db.update("result", { ...result, status: "running" });
    for (;;) {
      if (
        (retry &&
          !(await this.waitForRetry(
            run.id,
            result.id,
            retry,
            onRetryWaiting,
          ))) ||
        !(await this.acquireExecution(run.id, result.id))
      ) {
        this.db.update("result", {
          ...this.db.require("result", result.id),
          status: "interrupted",
        });
        return;
      }
      try {
        if (this.cleanupBlockedFor(savedTarget(run.manifest).kind))
          this.stopForCleanup(run.id);
        if (
          this.closing ||
          this.db.runIntent(run.id) !== "run" ||
          this.stopForResearchBudget(run)
        ) {
          this.db.update("result", {
            ...this.db.require("result", result.id),
            status: "interrupted",
          });
          return;
        }
        await this.executeAttempt(run, result);
      } finally {
        this.releaseExecution(run.id);
      }
      const latest = this.db.require("result", result.id);
      const attempt = this.db.require("attempt", latest.attemptIds.at(-1)!);
      const classification = attempt.failure?.classification;
      if (latest.status !== "failed" || !classification) return;
      const delay = automaticRetryDelay(
        classification,
        attempt.number,
        savedTarget(run.manifest).kind,
      );
      if (
        delay === undefined ||
        this.closing ||
        this.db.runIntent(run.id) !== "run"
      )
        return;
      if (this.stopForResearchBudget(run)) return;
      this.admissionLimits.set(
        run.id,
        Math.max(1, Math.floor((this.admissionLimits.get(run.id) ?? 1) / 2)),
      );
      result = { ...latest, status: "running" };
      retry = this.db.transaction(() => {
        this.db.update("result", result);
        const event = this.db.append({
          runId: run.id,
          attemptId: attempt.id,
          type: "question.retry.waiting",
          message:
            "Provider capacity is temporarily unavailable. Waiting before a safe retry; concurrency has been reduced.",
          data: {
            delayMs: delay,
            nextAttempt: attempt.number + 1,
            concurrency: this.admissionLimits.get(run.id)!,
          },
        });
        return { createdAt: event.createdAt, delayMs: delay };
      });
    }
  }
  private stopForCleanup(
    runId: string,
    attemptId?: string,
    message = cleanupWarning,
  ): void {
    const run = this.db.require("run", runId);
    this.db.update("run", {
      ...run,
      status: run.intent === "cancel" ? "cancelling" : "halting",
      intent: run.intent === "cancel" ? "cancel" : "halt",
      // Only the invocation owning the unresolved resource delays cancellation.
      ...(attemptId ? { cleanupPending: true as const, error: message } : {}),
      updatedAt: now(),
    });
    if (attemptId)
      this.db.append({
        runId,
        attemptId,
        type: "target.cleanup.unavailable",
        message,
      });
  }
  private async executeAttempt(
    run: RunRecord,
    result: ResultRecord,
  ): Promise<void> {
    const question = run.manifest.questions.find(
      (q) => q.id === result.questionId,
    )!;
    const target = savedTarget(run.manifest);
    const attempt: AttemptRecord = {
      id: id("attempt"),
      resultId: result.id,
      runId: run.id,
      number: result.attemptIds.length + 1,
      startedAt: now(),
      status: "running",
      ...(target.kind === "external"
        ? { remoteCompletion: "not-dispatched" as const }
        : {}),
    };
    this.db.transaction(() => {
      this.db.insert("attempt", attempt);
      this.db.update("result", {
        ...result,
        status: "running",
        attemptIds: [...result.attemptIds, attempt.id],
      });
      this.db.append({
        runId: run.id,
        attemptId: attempt.id,
        type: "question.started",
        message: question.text,
        data: {
          resultId: result.id,
          questionId: question.id,
          repetition: result.repetition,
        },
      });
    });
    const controller = new AbortController();
    const admissionSignal = this.admissions.get(run.id)!.signal;
    this.controllers.get(run.id)!.set(attempt.id, controller);
    const artifactDirectory = join(
      this.directory,
      "artifacts",
      run.id,
      attempt.id,
    );
    let received: TargetOutput | undefined;
    let completed = false;
    let acceptingEvents = true;
    let toolActivity = false;
    try {
      await mkdir(artifactDirectory, { recursive: true, mode: 0o700 });
      admissionSignal.throwIfAborted();
      const parent = run.researchSessionId
        ? this.db.researchBudget(run.researchSessionId)
        : undefined;
      const timeoutMs = parent
        ? Math.max(
            1,
            Math.min(
              run.manifest.limits.timeoutMs,
              remainingResearchMs(parent),
            ),
          )
        : run.manifest.limits.timeoutMs;
      const output = await this.invocations.execute({
        attemptId: attempt.id,
        target,
        runId: run.id,
        repetition: result.repetition,
        question: {
          id: question.id,
          text: question.text,
          tags: question.tags,
          ...(question.context !== undefined
            ? { context: question.context }
            : {}),
          ...(question.evaluationGuidance
            ? { evaluationGuidance: question.evaluationGuidance }
            : {}),
          ...(question.answerFormat
            ? { answerFormat: question.answerFormat }
            : {}),
        },
        artifactDirectory,
        timeoutMs,
        maxOutputBytes: run.manifest.limits.maxOutputBytes,
        signal: controller.signal,
        admissionSignal,
        beforeAdmission: parent
          ? () => {
              // This attempt already reserves a slot while it waits.
              this.stopForResearchBudget(run, 0);
              admissionSignal.throwIfAborted();
            }
          : undefined,
        checkpoint: async (value) => {
          controller.signal.throwIfAborted();
          this.db.update("attempt", {
            ...this.db.require("attempt", attempt.id),
            adapterCheckpoint: value,
            remoteCompletion: "unknown",
          });
        },
        onEvent: (event) => {
          if (event.type.startsWith("tool.")) toolActivity = true;
          if (
            acceptingEvents &&
            this.db.require("result", result.id).attemptIds.at(-1) ===
              attempt.id
          ) {
            if (
              event.type === "target.cleanup.unavailable" &&
              this.cleanupBlockedFor(target.kind)
            )
              this.stopForCleanup(run.id, attempt.id, event.message);
            else
              this.db.append({
                runId: run.id,
                attemptId: attempt.id,
                ...event,
              });
          }
        },
      });
      acceptingEvents = false;
      targetOutputSchema.parse(output);
      received = output;
      const serialized = JSON.stringify(output);
      if (Buffer.byteLength(serialized) > run.manifest.limits.maxOutputBytes)
        throw new AppError(
          "evidence_limit",
          "Target evidence exceeds the configured output limit.",
        );
      await writeFile(
        join(artifactDirectory, "answer.pending.json"),
        serialized,
        { encoding: "utf8", flag: "wx", mode: 0o600 },
      );
      await rename(
        join(artifactDirectory, "answer.pending.json"),
        join(artifactDirectory, "answer.json"),
      );
      const sealed: AttemptRecord = {
        ...this.db.require("attempt", attempt.id),
        ...(target.kind === "external"
          ? { remoteCompletion: "observed" as const }
          : {}),
        status: "completed",
        finishedAt: now(),
        output,
        evidenceHash: digest(output),
      };
      this.db.transaction(() => {
        this.db.update("attempt", sealed);
        this.db.update("result", {
          ...this.db.require("result", result.id),
          status: "completed",
          completedAttemptId: attempt.id,
        });
        this.db.append({
          runId: run.id,
          attemptId: attempt.id,
          type: "answer.completed",
          message: output.text,
          data: { answer: output.answer, evidenceHash: sealed.evidenceHash! },
        });
      });
      completed = true;
      if (output.cleanup === "unavailable")
        this.stopForCleanup(
          run.id,
          attempt.id,
          "The answer is saved. " + cleanupWarning,
        );
      const assessment = await this.evaluation.assess(run, result, sealed);
      const excluded = judgeExcluded(
        run.manifest.evaluator.settings,
        result.questionId,
      );
      if (!excluded && run.manifest.judge.enabled) {
        try {
          const request = judgeRequest(
            run,
            run.manifest.judge,
            question,
            output,
          );
          if (controller.signal.aborted)
            throw new AppError(
              "interrupted",
              "Judge interrupted before admission.",
            );
          const admission = researchJudgeAdmission(this.db, this.usage, run);
          if (admission.reason)
            throw new AppError(
              "budget_exhausted",
              `Research budget: ${admission.reason}`,
            );
          this.db.append({
            runId: run.id,
            attemptId: attempt.id,
            type: "judge.started",
            message: "Independent judge started.",
          });
          assessment.judgeRequest = jsonSchema.parse(request);
          this.db.append({
            runId: run.id,
            attemptId: attempt.id,
            type: "judge.request",
            message: "Saved the original judge request before admission.",
            data: assessment.judgeRequest,
          });
          const outcome = await invokeJudge(
            this.runtime,
            this.db,
            {
              runId: run.id,
              attemptId: attempt.id,
              passId: `original_llm_${run.id}`,
            },
            {
              ...request,
              artifactDirectory: join(artifactDirectory, "judge"),
              timeoutMs: admission.timeoutMs,
              signal: controller.signal,
            },
          );
          Object.assign(assessment, outcome);
        } catch (error) {
          assessment.judgeSkipped = true;
          assessment.judgeError = errorMessage(error);
        }
      }
      this.db.insert(
        "assessment",
        { ...assessment, runId: run.id, id: id("assessment") },
        true,
      );
      if (!excluded && run.manifest.jevJudge) {
        const parent = run.researchSessionId
          ? this.db.researchBudget(run.researchSessionId)
          : undefined;
        const budget = parent
          ? checkResearchBudget(this.db, this.usage, parent, 0, run.id)
          : undefined;
        await this.jev.evaluate(
          run.id,
          attempt.id,
          run.manifest.jevJudge,
          "original",
          true,
          controller.signal,
          budget ? { code: "budget_exhausted", message: budget } : undefined,
        );
      }
      this.db.append({
        runId: run.id,
        attemptId: attempt.id,
        type: "evaluation.completed",
        message: assessment.deterministic.explanation,
        data: {
          status: assessment.deterministic.status,
          ...(assessment.judge ? { judge: assessment.judge.verdict } : {}),
          ...(assessment.judgeError
            ? { judgeError: assessment.judgeError }
            : {}),
        },
      });
    } catch (error) {
      if (completed) throw error;
      const code =
        error && typeof error === "object" && "code" in error
          ? String(error.code)
          : "engine_failure";
      const blocked = isCleanupAdmissionError(error);
      if (blocked) this.stopForCleanup(run.id);
      const beforeAdmission =
        blocked ||
        (admissionSignal.aborted && error === admissionSignal.reason);
      const interrupted =
        beforeAdmission ||
        (controller.signal.aborted && code !== "cleanup_failed");
      if (received?.cleanup === "unavailable")
        this.stopForCleanup(run.id, attempt.id);
      const classification = classifyExecutionFailure(error);
      if (received?.usage) classification.usage = received.usage;
      if (toolActivity) classification.retrySafety = "unsafe";
      const configurationBeforeDispatch =
        target.kind === "managed" &&
        classification.category === "configuration" &&
        classification.retrySafety === "not-started";
      const status =
        interrupted || configurationBeforeDispatch ? "interrupted" : "failed";
      const transport = received
        ? transportSummarySchema.safeParse(received.transport)
        : error && typeof error === "object" && "evidence" in error
          ? jsonSchema.safeParse(error.evidence)
          : undefined;
      const failure: AttemptRecord["failure"] = {
        code,
        classification,
        ...(transport?.success ? { transport: transport.data } : {}),
      };
      if (
        target.kind === "external" &&
        failure.transport !== undefined &&
        Buffer.byteLength(JSON.stringify(failure)) >
          run.manifest.limits.maxOutputBytes
      ) {
        const summary = transportSummarySchema.safeParse(failure.transport);
        if (summary.success) failure.transport = summary.data;
        else delete failure.transport;
      }
      const remoteCompletion =
        received && target.kind === "external"
          ? "observed"
          : reportedCompletion(error);
      this.db.transaction(() => {
        this.db.update("attempt", {
          ...this.db.require("attempt", attempt.id),
          status,
          finishedAt: now(),
          error: errorMessage(error),
          failure,
          ...(beforeAdmission || configurationBeforeDispatch
            ? { notDispatched: true as const }
            : {}),
          ...(remoteCompletion ? { remoteCompletion } : {}),
        });
        this.db.update("result", {
          ...this.db.require("result", result.id),
          status,
        });
        this.db.append({
          runId: run.id,
          attemptId: attempt.id,
          type: `question.${status}`,
          message: errorMessage(error),
        });
      });
      const configurationBlocked = ["authentication", "configuration"].includes(
        classification.category,
      );
      if (
        !interrupted &&
        (configurationBlocked ||
          (!(
            classification.transient &&
            ["rate-limit", "provider-capacity"].includes(
              classification.category,
            )
          ) &&
            ![
              "target_failure",
              "timeout",
              "output_limit",
              "evidence_failure",
              "evidence_limit",
              "http_error",
              "protocol_error",
              "request_too_large",
              "response_too_large",
              "invalid_response",
              "answer_mapping",
              "transport_error",
              "invalid_json",
              "answer_missing",
              "submission_rejected",
              "tool_rejected",
            ].includes(code)))
      ) {
        if (code === "cleanup_failed")
          this.stopForCleanup(run.id, attempt.id, errorMessage(error));
        else {
          const current = this.db.require("run", run.id);
          if (current.intent !== "cancel")
            this.db.update("run", {
              ...current,
              status: "halting",
              intent: "halt",
              error: errorMessage(error),
              updatedAt: now(),
            });
        }
        for (const active of this.controllers.get(run.id)?.values() ?? [])
          active.abort(new Error("A fatal execution failure stopped the run."));
        if (!configurationBlocked) throw error;
      }
    } finally {
      acceptingEvents = false;
      this.controllers.get(run.id)?.delete(attempt.id);
    }
  }
  exportAgent(runId: string): Json {
    const run = this.db.require("run", runId);
    const agent: AgentConfig = managedAgent(savedTarget(run.manifest));
    const connectionsByToken = new Map<string, Set<string>>();
    return {
      schemaVersion: 1,
      exportedFrom: { runId, manifestDigest: run.manifest.digest },
      agent: {
        harness: agent.harness,
        model: agent.model,
        systemPrompt: agent.systemPrompt,
        settings: agent.settings,
        tools: agent.tools,
        connections: agent.connections.map((binding) => ({
          ...binding,
          credentials: Object.fromEntries(
            (binding.credentialFields ?? []).map((field) => {
              const token = `${binding.provider.toUpperCase()}_${field.toUpperCase()}`;
              const ids = connectionsByToken.get(token) ?? new Set<string>();
              ids.add(binding.connectionId);
              connectionsByToken.set(token, ids);
              const index = [...ids].indexOf(binding.connectionId);
              const suffix = index === 0 ? "" : `_${index + 1}`;
              return [field, "${" + token + suffix + "}"];
            }),
          ),
        })),
      },
    } as Json;
  }
  exportTarget(runId: string): Json {
    const run = this.db.require("run", runId);
    const target = savedTarget(run.manifest);
    if (target.kind === "managed") return this.exportAgent(runId);
    const configuration = this.runtime.exportTargetConfiguration(target);
    return {
      schemaVersion: 2,
      exportedFrom: { runId, manifestDigest: run.manifest.digest },
      scope: "external-invocation",
      target: { ...target, configuration },
    };
  }
  async waitFor(runId: string): Promise<void> {
    await this.jobs.get(runId);
  }
  async sample(
    input: CommandInput<"targets.sample">,
    signal: AbortSignal = new AbortController().signal,
  ) {
    signal.throwIfAborted();
    this.requireTargetAdmission(input.target.kind);
    const { target } = await this.runtime.resolveTarget(input.target);
    signal.throwIfAborted();
    const attemptId = id("sample");
    const artifactDirectory = sampleDirectory(this.directory, attemptId);
    await mkdir(artifactDirectory, { recursive: true, mode: 0o700 });
    const staging = join(artifactDirectory, "sample.tmp");
    try {
      await writeFile(
        staging,
        JSON.stringify({
          schemaVersion: 1,
          target,
          question: publicQuestionSchema.parse(input.question),
          createdAt: now(),
          timeoutMs: input.timeoutMs ?? 120000,
        }),
        { mode: 0o600, flag: "wx" },
      );
      const publish = () => {
        signal.throwIfAborted();
        return rename(staging, join(artifactDirectory, "sample.json"));
      };
      if (target.kind === "external")
        await this.runtime.externalTargets.retain(target, {
          attemptId,
          publish,
        });
      else await publish();
    } catch (error) {
      await rm(staging, { force: true });
      throw error;
    }
    let cleanupError: string | undefined;
    let checkpointed = false;
    const output = await this.invocations
      .execute({
        target,
        runId: "sample",
        attemptId,
        repetition: 1,
        question: publicQuestionSchema.parse(input.question),
        timeoutMs: input.timeoutMs ?? 120000,
        maxOutputBytes: 4 * 1024 * 1024,
        artifactDirectory,
        signal,
        onEvent: (event) => {
          if (
            event.type === "target.cleanup.unavailable" &&
            this.cleanupBlockedFor(target.kind)
          )
            cleanupError = event.message;
        },
        checkpoint: async () => {
          checkpointed = true;
        },
      })
      .catch((error: unknown) => {
        const failure = error && typeof error === "object" ? error : {};
        const code =
          "code" in failure && typeof failure.code === "string"
            ? failure.code
            : cleanupError
              ? "cleanup_failed"
              : "internal_error";
        const transport = transportSummarySchema
          .pick({ httpStatus: true })
          .safeParse("evidence" in failure ? failure.evidence : undefined);
        const status = transport.data?.httpStatus;
        const completion =
          reportedCompletion(error) ??
          (checkpointed || status ? "unknown" : "not-dispatched");
        const combined = new AppError(
          code,
          [
            errorMessage(error),
            status ? `HTTP ${status}.` : undefined,
            completion === "not-dispatched"
              ? "The sample was not sent."
              : "Remote completion is unknown. Sending another sample may repeat work.",
            cleanupError,
          ]
            .filter(Boolean)
            .join(" "),
        );
        combined.cause = error;
        throw combined;
      });
    await writeFile(
      join(artifactDirectory, "answer.json"),
      JSON.stringify(output),
      { mode: 0o600, flag: "wx" },
    );
    if (output.cleanup === "unavailable" || cleanupError)
      throw new AppError(
        "cleanup_failed",
        "The sample answer is saved. " + (cleanupError ?? cleanupWarning),
      );
    return output;
  }
  async waitForIdle(): Promise<void> {
    while (this.jobs.size) await Promise.all([...this.jobs.values()]);
  }
  async close(): Promise<void> {
    this.closing = true;
    await stopAndDrain(this.jobs, (runId) => {
      const run = this.db.require("run", runId);
      if (allowedActions(run.status).includes("halt"))
        this.control(runId, "halt");
    });
  }
}
