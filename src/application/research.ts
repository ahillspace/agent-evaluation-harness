import { publicMcpResult } from "../contracts/mcp-result.js";
import { savedTarget, managedAgent } from "../contracts/targets.js";
import { join } from "node:path";
import {
  runStatuses,
  type AgentConfig,
  type Assessment,
  type Control,
  type Json,
  type ResearchEvidenceRequest,
  type ResearchInput,
  type ResearchRecord,
  type ResearchOutcome,
  type ResearchTurn,
  type ResearchView,
  type RuntimePort,
} from "../contracts.js";
import { AppError, errorMessage } from "../domain/errors.js";
import { digest, id, now } from "../domain/identity.js";
import {
  allowedActions,
  controlTransition,
  isTerminal,
} from "../domain/lifecycle.js";
import { Database } from "../storage/database.js";
import { EvaluationService } from "./evaluations.js";
import { RunService } from "./runs.js";
import { stopAndDrain } from "./job-shutdown.js";
import type { UsageProjection } from "./usage-projection.js";
import { checkResearchBudget } from "./research-budget.js";
import {
  durationBudgetReached,
  remainingResearchMs,
  researchDeadline,
} from "../domain/research-budget.js";
import { modelOnlyAgent } from "../contracts/model-settings.js";
import {
  researchAgentKey,
  validateResearchProposal,
} from "../domain/research-proposal.js";
import { jevAnswerVerdict } from "../domain/jev-answer.js";
import { classifyExecutionFailure } from "../domain/execution-retry.js";

const defaultStopReason = "The researcher finished without another candidate.";

function permittedStopReason(
  session: ResearchRecord,
  output: ResearchTurn,
): string | undefined {
  const reason = output.reason?.trim();
  if (
    session.configuration.allowResearcherStop === false &&
    !(output.stopCategory === "blocked" && reason)
  )
    return undefined;
  return reason || defaultStopReason;
}

function retirePendingTurn(
  session: ResearchRecord,
  error?: unknown,
): ResearchRecord {
  if (!session.pendingTurn) return session;
  // Older engines left a counted interruption pending on a settled session.
  const counted = session.status === "halted" || session.status === "paused";
  return {
    ...session,
    pendingTurn: undefined,
    interruptedTurns:
      counted && session.interruptedTurns
        ? session.interruptedTurns - 1
        : session.interruptedTurns,
    interruptions: [
      ...(session.interruptions ?? []),
      {
        ...session.pendingTurn,
        runId: session.currentRunId,
        beforeTurn: session.turns.length,
        usage: classifyExecutionFailure(error).usage,
        usageScope:
          session.configuration.researcher.harness === "codex"
            ? "conversation"
            : "turn",
      },
    ],
  };
}

export class ResearchService {
  private readonly jobs = new Map<string, Promise<void>>();
  private readonly controllers = new Map<
    string,
    { execution: AbortController; admission: AbortController }
  >();
  private closing = false;
  constructor(
    private readonly db: Database,
    private readonly runtime: RuntimePort,
    private readonly runs: RunService,
    private readonly evaluations: EvaluationService,
    private readonly directory: string,
    private readonly usage: UsageProjection,
  ) {}
  recover(): void {
    const status = runStatuses.filter((value) => !isTerminal(value));
    for (const session of this.db.list("research", { status })) {
      const error =
        !session.baselineRunId || !session.currentRunId
          ? "The baseline was not saved before interruption. Start another session explicitly."
          : session.phase === "researching" && !session.conversationId
            ? "The researcher conversation ID was not durably acknowledged before interruption. Start another session explicitly."
            : undefined;
      const intent = session.intent === "run" ? "halt" : session.intent;
      // The engine may have exited between the parent and child control writes.
      // Run recovery has already reconciled outstanding work and resources.
      if (intent === "cancel" && session.currentRunId) {
        const child = this.db.require("run", session.currentRunId);
        if (allowedActions(child.status).includes("cancel"))
          this.runs.control(child.id, "cancel");
      }
      this.db.update("research", {
        ...retirePendingTurn(session),
        intent,
        status:
          intent === "cancel"
            ? "cancelled"
            : error
              ? "failed"
              : intent === "pause"
                ? "paused"
                : "halted",
        error:
          intent === "cancel"
            ? undefined
            : (error ?? this.db.get("run", session.currentRunId)?.error),
        updatedAt: now(),
      });
    }
  }
  async launch(input: ResearchInput): Promise<ResearchView> {
    if (input.baseline.idempotencyKey && !input.idempotencyKey)
      throw new AppError(
        "invalid_input",
        "Move baseline.idempotencyKey to the top-level idempotencyKey to protect the entire research session.",
      );
    if (
      (input.selectionMetric === "llm" && !input.baseline.judge.enabled) ||
      (input.selectionMetric === "jev" && !input.baseline.jevJudge)
    )
      throw new AppError(
        "invalid_input",
        "The research selection metric requires its judge to be enabled for the baseline and every candidate.",
      );
    if (input.baseline.target.kind !== "managed")
      throw new AppError(
        "invalid_input",
        "Research requires a managed target.",
      );
    const key = input.idempotencyKey
      ? `research:${input.idempotencyKey}`
      : undefined;
    const hash = digest(input);
    if (key) {
      const existing = this.db.idempotent(key, hash, input);
      if (existing) return this.view(existing.id);
    }
    const bank = this.db.require("bankRevision", input.baseline.bankRevisionId);
    const invocationCount =
      (input.baseline.questionIds?.length ?? bank.questions.length) *
      input.baseline.repetitions;
    if (invocationCount > input.maxTargetInvocations)
      throw new AppError(
        "budget_exceeded",
        "The baseline exceeds the target invocation budget.",
      );
    const researcher = await this.runtime.resolveAgent(
      modelOnlyAgent(input.researcher),
    );
    const sessionId = id("research");
    const baseline = await this.runs.prepareLaunch(
      { ...input.baseline, name: `${input.name}: baseline` },
      sessionId,
    );
    const savedId = this.db.transaction(() => {
      if (key) {
        const existing = this.db.idempotent(key, hash, input);
        if (existing) return existing.id;
      }
      this.db.insert("research", {
        id: sessionId,
        name: input.name,
        createdAt: baseline.createdAt,
        updatedAt: baseline.updatedAt,
        status: "queued",
        intent: "run",
        configuration: {
          ...input,
          researcher,
          baseline: {
            ...input.baseline,
            target: savedTarget(baseline.manifest),
            judge: baseline.manifest.judge,
          },
        },
        baselineRunId: baseline.id,
        currentRunId: baseline.id,
        bestRunId: baseline.id,
        runIds: [baseline.id],
        phase: "baseline",
        turns: [],
      });
      this.runs.insertPrepared(baseline);
      if (key) this.db.remember(key, hash, "research", sessionId);
      return sessionId;
    });
    if (savedId === sessionId) {
      this.runs.schedule(baseline.id);
      this.schedule(sessionId);
    }
    return this.view(savedId);
  }
  view(sessionId: string, cursor = 0): ResearchView {
    const session = this.db.researchSummary(sessionId);
    const events = this.db.events({ sessionId }, cursor, {
      summary: true,
      limit: 200,
    });
    return {
      session,
      allowedActions: allowedActions(session.status).filter(
        (action) =>
          action !== "resume" || !this.runs.cleanupBlockedFor("managed"),
      ),
      events,
      cursor: events.at(-1)?.sequence ?? cursor,
    };
  }
  control(sessionId: string, action: Control): ResearchView {
    const session = this.db.require("research", sessionId);
    const transition = controlTransition(session.status, action);
    if (action === "resume") this.runs.requireTargetAdmission("managed");
    this.db.update("research", {
      ...session,
      ...transition,
      ...(action === "resume" ? { error: undefined } : {}),
      updatedAt: now(),
    });
    this.db.append({
      sessionId,
      type: "research.control.requested",
      message: `${action} requested.`,
      data: { action },
    });
    const controllers = this.controllers.get(sessionId);
    if (action !== "resume") controllers?.admission.abort(new Error(action));
    if (action === "halt" || action === "cancel")
      controllers?.execution.abort(new Error(action));
    if (session.currentRunId) {
      const run = this.db.require("run", session.currentRunId);
      // Resume can recover a parent interrupted after the child reached its budget.
      const budgetStopped =
        action === "resume" &&
        run.status === "halted" &&
        this.db.researchBudgetStop(run.id) !== undefined;
      if (!budgetStopped && allowedActions(run.status).includes(action))
        this.runs.control(run.id, action);
    }
    if (action === "resume") this.schedule(sessionId);
    else if (!this.jobs.has(sessionId)) this.settle(sessionId);
    return this.view(sessionId);
  }
  evidence(
    sessionId: string,
    request: ResearchEvidenceRequest,
    turn?: number,
  ): Json {
    const session = this.db.require("research", sessionId);
    if (!session.runIds.includes(request.runId))
      throw new AppError(
        "forbidden",
        "Research evidence is limited to this session.",
      );
    const view = this.runs.view(request.runId);
    const results =
      request.resultId !== undefined
        ? view.results.filter((r) => r.id === request.resultId)
        : view.results;
    if (request.resultId !== undefined && !results.length)
      throw new AppError(
        "not_found",
        "The requested result does not belong to this run.",
      );
    const actor = turn === undefined ? "Operator" : `Researcher turn ${turn}`;
    const scope = request.resultId
      ? `result ${request.resultId}`
      : "all results";
    this.db.append({
      sessionId,
      runId: request.runId,
      type: request.includeGold
        ? "research.gold.retrieved"
        : "research.evidence.retrieved",
      message: request.includeGold
        ? `${actor} retrieved expected answers for ${scope} in ${request.runId}.`
        : `${actor} retrieved saved run evidence for ${scope}.`,
      data: {
        source: turn === undefined ? "operator" : "researcher",
        turn: turn ?? null,
        resultId: request.resultId ?? null,
        includeGold: request.includeGold ?? false,
      },
    });
    const agent = managedAgent(savedTarget(view.run.manifest));
    // Bedrock records the MCP result in both its transcript and the event log.
    // Project at read time so older sealed evidence gets the same protection.
    const project = (events: Json[]) =>
      agent.harness === "bedrock"
        ? events.map((event) =>
            event &&
            typeof event === "object" &&
            !Array.isArray(event) &&
            event.type === "tool.completed" &&
            event.data !== undefined
              ? { ...event, data: publicMcpResult(event.data) }
              : event,
          )
        : events;
    return {
      runId: view.run.id,
      agent: agent as unknown as Json,
      results: results.map((result) => {
        const question = view.run.manifest.questions.find(
          (q) => q.id === result.questionId,
        )!;
        return {
          resultId: result.id,
          repetition: result.repetition,
          question: question.text,
          context: question.context ?? null,
          status: result.status,
          jevAssessments: view.jevAssessments
            .filter(
              (record) => record.resultId === result.id && record.published,
            )
            .map((record) => ({
              assessmentId: record.id,
              status: record.status,
              checks: (record.checks as unknown as Json) ?? null,
              reviewRequired: record.reviewRequired ?? false,
            })),
          attempts: this.db
            .list("attempt", { runId: request.runId, resultId: result.id })
            .map((attempt) => {
              const pageSize = 200;
              const page = this.db.events(
                { runId: request.runId, attemptId: attempt.id },
                request.eventCursor,
                { limit: pageSize + 1 },
              );
              const events = page
                .slice(0, pageSize)
                .filter(
                  (event) =>
                    request.includeGold ||
                    !(
                      event.type.startsWith("evaluation.") ||
                      event.type.startsWith("judge.")
                    ),
                );
              const output = attempt.output;
              return {
                id: attempt.id,
                status: attempt.status,
                output: Array.isArray(output?.transcript)
                  ? { ...output, transcript: project(output.transcript) }
                  : (output ?? null),
                error: attempt.error ?? null,
                events: project(events as unknown as Json[]),
                ...(page.length > pageSize
                  ? { nextEventCursor: page[pageSize - 1]!.sequence }
                  : {}),
              };
            }),
          ...(request.includeGold ? { expected: question.expected } : {}),
        };
      }),
    };
  }
  private schedule(sessionId: string): void {
    if (this.jobs.has(sessionId) || this.closing) return;
    const job = this.drive(sessionId)
      .catch((error: unknown) => {
        const current = retirePendingTurn(
          this.db.require("research", sessionId),
          error,
        );
        const code =
          error && typeof error === "object" && "code" in error
            ? String(error.code)
            : "";
        if (
          current.intent !== "run" &&
          code !== "cleanup_failed" &&
          (current.intent === "cancel" ||
            current.pendingProposal ||
            (current.conversationId && code === "interrupted"))
        )
          this.settle(sessionId, current);
        else
          this.db.update("research", {
            ...current,
            status: "failed",
            error: errorMessage(error),
            updatedAt: now(),
          });
        this.db.append({
          sessionId,
          type: "research.error",
          message: errorMessage(error),
        });
      })
      .finally(() => {
        this.jobs.delete(sessionId);
        this.controllers.delete(sessionId);
      });
    this.jobs.set(sessionId, job);
  }
  private stop(session: ResearchRecord, reason: string): void {
    this.db.update("research", {
      ...session,
      status: "completed",
      phase: "finished",
      stopReason: reason,
      updatedAt: now(),
    });
    this.db.append({
      sessionId: session.id,
      type: "research.completed",
      message: reason,
    });
  }
  private savedStopReason(session: ResearchRecord): string | undefined {
    const turn = session.turns.at(-1);
    if (!turn) return;
    if (turn.outcome)
      return turn.outcome.control === "stop"
        ? (turn.outcome.reason ?? defaultStopReason)
        : undefined;
    // Older paused decisions saved only the request. Use the same input
    // ownership as usage accounting and never infer a stop from a missing proposal.
    if (
      session.phase !== "evaluating" ||
      session.pendingTurn ||
      session.pendingProposal ||
      (turn.output.control ?? turn.output.decision) !== "stop" ||
      this.db.researchUsage(session.id).turns.at(-1)?.runId !==
        session.currentRunId
    )
      return;
    return permittedStopReason(session, turn.output);
  }
  private budgetReason(
    session: ResearchRecord,
    receivedTurn?: ResearchTurn,
  ): string | undefined {
    const limits = session.configuration;
    if (
      (receivedTurn || session.pendingProposal) &&
      session.runIds.length - 1 >= limits.maxCandidates
    )
      return "Candidate budget reached.";
    const spent = checkResearchBudget(
      this.db,
      this.usage,
      session,
      0,
      undefined,
      receivedTurn,
    );
    if (spent) return spent;
    if (session.pendingProposal) {
      const { manifest } = this.db.require("run", session.baselineRunId);
      const estimated = manifest.questions.length * manifest.repetitions;
      const used = this.db.researchTargetCount(session.runIds);
      if (used + estimated > limits.maxTargetInvocations)
        return "The next candidate exceeds the remaining target invocation budget.";
    } else if (
      (session.researcherInvocations ?? session.turns.length) >=
      limits.maxResearcherTurns
    )
      return "Researcher turn budget reached.";
  }
  private validateProposal(
    session: ResearchRecord,
    proposal: AgentConfig,
  ): AgentConfig {
    const { manifest } = this.db.require("run", session.baselineRunId);
    const disclosed = this.db.researchGoldQuestions(session.id);
    return validateResearchProposal(
      session.configuration,
      managedAgent(savedTarget(manifest)),
      proposal,
      manifest.questions
        .filter((question) => disclosed.has(null) || disclosed.has(question.id))
        .map((question) => question.expected),
    );
  }
  private metrics(session: ResearchRecord, runId: string) {
    const baseline = this.db.require("run", session.baselineRunId);
    const settings = baseline.manifest.evaluator.settings;
    const eligibleQuestions = new Set(
      baseline.manifest.questions
        .filter(
          (question) =>
            ({ ...settings, ...settings.questionOverrides[question.id] })
              .referenceDisposition !== "needs_review",
        )
        .map((question) => question.id),
    );
    const eligible = eligibleQuestions.size * baseline.manifest.repetitions;
    const results = this.db
      .list("result", { runId })
      .filter((result) => eligibleQuestions.has(result.questionId));
    const metric = session.configuration.selectionMetric ?? "deterministic";
    const assessments = new Map<string, Assessment>();
    const jev = new Map<string, boolean | undefined>();
    if (metric === "jev") {
      for (const item of this.db.list("jevAssessment", { runId })) {
        if (item.kind !== "original") continue;
        const key = JSON.stringify([item.resultId, item.attemptId]);
        if (!jev.has(key)) jev.set(key, jevAnswerVerdict(item));
      }
    } else {
      for (const item of this.evaluations.original(runId).assessments) {
        const { resultId } = item;
        if (!assessments.has(resultId)) assessments.set(resultId, item);
      }
    }
    let correct = 0,
      judged = 0;
    for (const result of results) {
      const assessment = assessments.get(result.id);
      let verdict: boolean | undefined;
      if (metric === "deterministic") {
        const status = assessment?.deterministic.status;
        verdict =
          status === "correct"
            ? true
            : status === "incorrect"
              ? false
              : undefined;
      } else if (metric === "llm")
        verdict = assessment?.judgeError
          ? undefined
          : (assessment?.judge?.verdict ?? undefined);
      else {
        verdict = jev.get(
          JSON.stringify([result.id, result.completedAttemptId]),
        );
      }
      if (verdict !== undefined) judged++;
      if (verdict) correct++;
    }
    const run = this.db.require("run", runId);
    // Only inclusive totals are needed here, without replaying provider events.
    const attempts = this.usage.attempts(run, { recoverEvents: false });
    const start = attempts.reduce(
      (first, item) => Math.min(first, Date.parse(item.startedAt)),
      Infinity,
    );
    const end = Date.parse(run.updatedAt);
    const tokens = attempts.reduce<number | null>(
      (total, { usage, notDispatched }) => {
        if (notDispatched) return total;
        return total === null ||
          usage?.inputTokens === undefined ||
          usage.outputTokens === undefined
          ? null
          : total + usage.inputTokens + usage.outputTokens;
      },
      0,
    );
    return {
      runId,
      tokens,
      durationMs: Number.isFinite(start) && end >= start ? end - start : null,
      metric,
      correct,
      judged,
      eligible,
      accuracy: judged ? correct / judged : null,
      eligibleOutcome: eligible ? correct / eligible : null,
      judgedAccuracy: judged ? correct / judged : null,
      coverage: eligible ? judged / eligible : 0,
      completed: results.filter((result) => result.status === "completed")
        .length,
      failed: results.filter((result) => result.status === "failed").length,
    };
  }
  private async drive(sessionId: string): Promise<void> {
    let session = this.db.require("research", sessionId);
    this.db.update("research", {
      ...session,
      status: "running",
      updatedAt: now(),
    });
    while (!this.closing) {
      session = this.db.require("research", sessionId);
      if (session.intent !== "run") return this.settle(sessionId);
      await this.runs.waitFor(session.currentRunId);
      session = this.db.require("research", sessionId);
      if (session.intent !== "run") return this.settle(sessionId);
      const current = this.db.require("run", session.currentRunId);
      if (current.status === "halted") {
        const reason = this.db.researchBudgetStop(current.id);
        if (reason !== undefined && !current.cleanupPending)
          return this.stop(session, reason);
        this.settle(sessionId, {
          ...session,
          intent: "halt",
          error: current.error,
        });
        return;
      }
      if (current.status !== "completed")
        throw new AppError(
          "evaluation_incomplete",
          `Research requires a completed run; the current run is ${current.status}.`,
        );
      const savedStop = this.savedStopReason(session);
      if (savedStop !== undefined) return this.stop(session, savedStop);
      const budget = this.budgetReason(session);
      if (budget) return this.stop(session, budget);
      if (session.pendingProposal) {
        const baseline = this.db.require("run", session.baselineRunId);
        const child = await this.runs.prepareLaunch(
          {
            ...session.configuration.baseline,
            bankRevisionId: baseline.manifest.bank.id,
            evaluatorRevisionId: baseline.manifest.evaluator.id,
            questionIds: baseline.manifest.questions.map((q) => q.id),
            limits: baseline.manifest.limits,
            repetitions: baseline.manifest.repetitions,
            name: `${session.name}: candidate ${session.runIds.length}`,
            target: {
              kind: "managed",
              agent: this.validateProposal(session, session.pendingProposal),
            },
          },
          session.id,
          baseline.manifest,
        );
        // Preparation may yield to a control or consume the remaining duration.
        session = this.db.require("research", sessionId);
        if (session.intent !== "run") return this.settle(sessionId);
        const expired = this.budgetReason(session);
        if (expired) return this.stop(session, expired);
        const candidate = researchAgentKey(
          managedAgent(savedTarget(child.manifest)),
        );
        const repeated = session.runIds.some(
          (runId) =>
            researchAgentKey(
              managedAgent(savedTarget(this.db.require("run", runId).manifest)),
            ) === candidate,
        );
        this.db.transaction(() => {
          if (repeated) {
            this.db.append({
              sessionId,
              type: "research.continuation.required",
              message:
                "The proposed configuration has already been evaluated. Requesting a distinct candidate in the same conversation.",
            });
          } else this.runs.insertPrepared(child);
          this.db.update("research", {
            ...session,
            phase: "evaluating",
            pendingProposal: undefined,
            ...(repeated
              ? {}
              : {
                  currentRunId: child.id,
                  runIds: [...session.runIds, child.id],
                }),
            updatedAt: now(),
          });
        });
        if (!repeated) this.runs.schedule(child.id);
        continue;
      }
      let initial = !session.conversationId;
      if (session.conversationId && !session.turns.length) {
        if (this.runtime.researcherNeedsInitialPrompt) {
          initial = await this.runtime.researcherNeedsInitialPrompt(
            sessionId,
            session.configuration.researcher.harness,
            session.conversationId,
          );
          session = this.db.require("research", sessionId);
          if (session.intent !== "run") return this.settle(sessionId);
        }
        this.db.append({
          sessionId,
          type: "research.recovery",
          message:
            "Resuming the acknowledged provider conversation after interruption.",
        });
      }
      const summary = this.metrics(session, current.id);
      const { allowResearcherStop = true, stopGuidance = "" } =
        session.configuration;
      const message = initial
        ? JSON.stringify({
            instructions:
              "Optimize the agent configuration. Retrieve run evidence through the provided read interface. Request gold answers only explicitly when necessary. Never copy retrieved private answers into a proposed configuration. Objective weights and order guide your choices. Compare target input plus output tokens and elapsed run durationMs when reported. Null means unavailable. Return disposition keep or discard for the evaluated configuration independently of control continue or stop. Include a complete new proposal when continuing. Accuracy uses completed correctness judgments. Selection uses eligibleOutcome with the fixed eligible baseline denominator; missing executions and unavailable judgments do not shrink it. A candidate cannot replace the best run with worse eligibleOutcome or reduced coverage. Do not change evaluation rules or exceed mutation limits.",
            objective: session.configuration.objective,
            objectiveMetrics: session.configuration.objectiveMetrics,
            objectiveMode: session.configuration.objectiveMode,
            guidance: session.configuration.guidance,
            stopping: {
              allowed: allowResearcherStop,
              guidance: allowResearcherStop ? stopGuidance : "",
              rule: allowResearcherStop
                ? "Use control stop to finish, and still give the evaluated candidate a disposition."
                : "Do not stop solely because improvement seems unlikely. Propose a distinct candidate until a hard budget is reached. A technical blocker permits control stop with stopCategory blocked and a concrete reason.",
            },
            startingAgent: managedAgent(savedTarget(current.manifest)),
            allowedChanges: session.configuration.allowedChanges,
            searchSpace: session.configuration.searchSpace,
            budgets: {
              maxCandidates: session.configuration.maxCandidates,
              maxDurationMs: session.configuration.maxDurationMs,
              maxTargetInvocations: session.configuration.maxTargetInvocations,
              maxResearcherTurns: session.configuration.maxResearcherTurns,
              maxTotalTokens: session.configuration.maxTotalTokens,
              maxCostUsd: session.configuration.maxCostUsd,
            },
            baselineRun: summary,
          })
        : JSON.stringify({
            completedRun: summary,
            bestRun: this.metrics(session, session.bestRunId),
            remainingCandidates: Math.max(
              0,
              session.configuration.maxCandidates - (session.runIds.length - 1),
            ),
            allowResearcherStop,
            decisionNeeded:
              "Return disposition keep or discard, independently of control continue or stop. To continue, propose a distinct unevaluated configuration. If early stopping is disabled, stop only for a concrete technical blocker or an exhausted hard budget.",
          });
      if (remainingResearchMs(session) <= 0)
        return this.stop(session, durationBudgetReached);
      const turnNumber =
        (session.researcherInvocations ?? session.turns.length) + 1;
      this.db.update("research", {
        ...session,
        phase: "researching",
        pendingTurn: { input: message, startedAt: now() },
        researcherInvocations: turnNumber,
        updatedAt: now(),
      });
      const controller = new AbortController();
      const admission = new AbortController();
      this.controllers.set(sessionId, { execution: controller, admission });
      this.db.append({
        sessionId,
        type: "research.turn.started",
        message: initial
          ? "Preparing the researcher conversation after baseline evaluation."
          : "Preparing to resume the same researcher conversation.",
      });
      this.db.append({
        sessionId,
        type: "research.turn.requested",
        message: "Saved researcher input before provider admission.",
        data: {
          input: message,
          conversationId: session.conversationId ?? null,
        },
      });
      const remaining = remainingResearchMs(session);
      // The checkpoint itself can consume the time left. Finish from the
      // pre-checkpoint session so an unsent turn has no pending input or charge.
      if (remaining <= 0) return this.stop(session, durationBudgetReached);
      const request = this.runtime.researcher({
        sessionId,
        ...(session.conversationId
          ? { conversationId: session.conversationId }
          : {}),
        configuration: session.configuration.researcher,
        message,
        artifactDirectory: join(
          this.directory,
          "artifacts",
          sessionId,
          `turn-${turnNumber}`,
        ),
        timeoutMs: Math.min(
          session.configuration.baseline.limits.timeoutMs,
          remaining,
        ),
        deadlineAt: researchDeadline(session),
        signal: controller.signal,
        admissionSignal: admission.signal,
        onEvent: (event) => {
          if (
            event.type === "conversation.created" &&
            event.data &&
            typeof event.data === "object" &&
            !Array.isArray(event.data) &&
            typeof event.data.conversationId === "string"
          ) {
            const latest = this.db.require("research", sessionId);
            if (
              latest.conversationId &&
              latest.conversationId !== event.data.conversationId
            ) {
              controller.abort(new Error("Research conversation changed."));
              throw new AppError(
                "continuity_lost",
                "The provider attempted to replace the research conversation.",
              );
            }
            this.db.update("research", {
              ...latest,
              conversationId: event.data.conversationId,
            });
          }
          this.db.append({ sessionId, ...event });
        },
        readEvidence: async (request) =>
          this.evidence(sessionId, request, turnNumber),
      });
      const output = await request.catch((error: unknown) => {
        if (admission.signal.aborted && error === admission.signal.reason)
          return undefined;
        if (
          error instanceof Error &&
          "code" in error &&
          error.code === "research_deadline_before_admission"
        )
          return undefined;
        throw error;
      });
      const latest = this.db.require("research", sessionId);
      if (!output) {
        // Runtime setup yielded to controls, but the turn was never submitted.
        if (latest.intent !== "run")
          return this.settle(sessionId, {
            ...session,
            conversationId: latest.conversationId,
            intent: latest.intent,
          });
        return this.stop(session, durationBudgetReached);
      }
      if (
        !output.conversationId ||
        (latest.conversationId &&
          latest.conversationId !== output.conversationId)
      )
        throw new AppError(
          "continuity_lost",
          "The provider did not preserve the exact research conversation ID.",
        );
      let proposed: AgentConfig | undefined;
      let rejection: string | undefined;
      try {
        if (!output.control && !output.decision && !output.proposal)
          throw new AppError(
            "invalid_decision",
            "The researcher did not return a control decision or proposal.",
          );
        if (output.proposal)
          proposed = this.validateProposal(latest, output.proposal);
      } catch (error) {
        rejection = errorMessage(error);
      }
      const disposition =
        output.disposition ??
        (output.decision === "keep" || output.decision === "discard"
          ? output.decision
          : undefined);
      const control =
        output.control ??
        (output.decision === "stop" || !proposed ? "stop" : "continue");
      const best = this.metrics(latest, latest.bestRunId);
      const acceptedKeep =
        latest.intent !== "cancel" &&
        !rejection &&
        disposition === "keep" &&
        summary.eligibleOutcome !== null &&
        (best.eligibleOutcome === null ||
          summary.eligibleOutcome >= best.eligibleOutcome) &&
        summary.coverage >= best.coverage;
      const voluntaryStop =
        control === "stop" ? permittedStopReason(latest, output) : undefined;
      const retainedRunId = acceptedKeep ? current.id : latest.bestRunId;
      const pendingProposal = control === "continue" ? proposed : undefined;
      const reason =
        latest.intent === "cancel"
          ? "Cancelled."
          : (rejection ??
            voluntaryStop ??
            this.budgetReason({ ...latest, pendingProposal }, output));
      const outcome: ResearchOutcome = {
        runId: current.id,
        acceptedKeep,
        retainedRunId,
        control: reason ? "stop" : "continue",
        reason,
        rejection,
      };
      const cleanupError =
        output.cleanup === "unavailable"
          ? "Researcher cleanup failed. Restart the engine to recover."
          : undefined;
      // A drained decision remains final across Pause or a cleanup halt.
      session = {
        ...latest,
        intent:
          cleanupError && latest.intent === "run" ? "halt" : latest.intent,
        conversationId: output.conversationId,
        phase: "evaluating",
        pendingTurn: undefined,
        turns: [
          ...latest.turns,
          {
            invocation: turnNumber,
            input: message,
            output,
            outcome,
            createdAt: now(),
          },
        ],
        bestRunId: retainedRunId,
        pendingProposal: reason ? undefined : pendingProposal,
        ...(rejection && latest.intent !== "cancel"
          ? { error: rejection, status: "failed" as const }
          : {}),
        ...(cleanupError ? { error: cleanupError } : {}),
        updatedAt: now(),
      };
      this.db.transaction(() => {
        this.db.update("research", session);
        this.db.append({
          sessionId,
          type: rejection ? "research.error" : "research.decision",
          message: rejection ?? output.reason ?? output.message,
          data: {
            decision: output.decision ?? null,
            disposition: disposition ?? null,
            control,
            acceptedKeep,
            retainedRunId,
            effectiveControl: outcome.control,
            selection: summary,
            runId: current.id,
            hasProposal: Boolean(proposed),
          },
        });
        if (cleanupError)
          this.db.append({
            sessionId,
            type: "research.cleanup.unavailable",
            message: cleanupError,
          });
      });
      if (session.intent !== "run") return this.settle(sessionId);
      if (rejection) return;
      if (reason) return this.stop(session, reason);
      if (!session.pendingProposal)
        this.db.append({
          sessionId,
          type: "research.continuation.required",
          message:
            "Early stopping is disabled or no candidate was provided. Requesting the next candidate in the same conversation.",
        });
    }
    this.settle(sessionId);
  }
  private settle(
    sessionId: string,
    session = this.db.require("research", sessionId),
  ): void {
    if (isTerminal(session.status)) return;
    if (session.intent === "cancel" && session.currentRunId) {
      if (
        session.turns.at(-1)?.output.cleanup === "unavailable" &&
        this.runtime.localCleanupBlocked
      )
        return;
      const child = this.db.require("run", session.currentRunId);
      // Startup reconciles the child's resources before recovering its parent.
      if (child.cleanupPending || child.status === "cancelling") {
        if (child.error && child.error !== session.error)
          this.db.update("research", {
            ...session,
            error: child.error,
            updatedAt: now(),
          });
        return;
      }
    }
    const status =
      session.intent === "cancel"
        ? "cancelled"
        : session.intent === "pause"
          ? "paused"
          : "halted";
    this.db.update("research", { ...session, status, updatedAt: now() });
    this.db.append({
      sessionId,
      type: `research.${status}`,
      message: `Research ${status}.`,
    });
  }
  async waitForIdle(): Promise<void> {
    while (this.jobs.size) await Promise.all([...this.jobs.values()]);
  }
  async close(): Promise<void> {
    this.closing = true;
    await stopAndDrain(this.jobs, (sessionId) => {
      const session = this.db.require("research", sessionId);
      if (allowedActions(session.status).includes("halt"))
        this.control(sessionId, "halt");
    });
  }
}
