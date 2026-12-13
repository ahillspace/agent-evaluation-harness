import type {
  AttemptSummary,
  CommandInput,
  ResultRecord,
  RunRecord,
  RuntimePort,
  TargetConfig,
  RunView,
} from "../contracts.js";
import { savedTarget } from "../contracts/targets.js";
import { AppError } from "../domain/errors.js";
import { digest, id, now } from "../domain/identity.js";
import { isTerminal } from "../domain/lifecycle.js";
import { Database } from "../storage/database.js";
import { validateLaunchPolicies } from "./calibration.js";
import { validateTargetEvidence } from "./evidence-requirements.js";

function slot(result: ResultRecord) {
  return `${result.repetition}:${result.questionId}`;
}

function selectFailed(failed: ResultRecord[], resultIds?: string[]) {
  const invalid = new AppError(
    "invalid_input",
    "Select only failed results, without duplicates. Completed answers cannot be retried here.",
  );
  if (!failed.length) throw invalid;
  if (!resultIds) return failed;
  const byId = new Map(failed.map((result) => [result.id, result]));
  return resultIds.map((id) => {
    const result = byId.get(id);
    if (!result) throw invalid;
    byId.delete(id);
    return result;
  });
}

/** Creates independent failed-slot runs without changing source evidence or research decisions. */
export class RunRetries {
  constructor(
    private readonly db: Database,
    private readonly runtime: RuntimePort,
    private readonly isActive: (runId: string) => boolean,
    private readonly targetAdmissionError: (
      kind: TargetConfig["kind"],
    ) => AppError | undefined,
  ) {}
  private activeRunReason(run: RunRecord): string | undefined {
    if (
      this.isActive(run.id) ||
      !(
        isTerminal(run.status) ||
        run.status === "paused" ||
        run.status === "halted"
      )
    )
      return "Stop active work before retrying failed questions.";
    return undefined;
  }
  async create(input: CommandInput<"runs.retry-failed">): Promise<RunRecord> {
    const key = `retry:${input.idempotencyKey}`,
      requestHash = digest(input);
    // Acknowledgment controls admission to new work.
    // Existing keys include the permission in their hash, so match either value.
    const alternateHash = digest({
      ...input,
      acknowledgeDuplicateWork: !input.acknowledgeDuplicateWork,
    });
    const replay = () =>
      this.db.idempotent(key, requestHash, input, alternateHash);
    const previous = replay();
    if (previous) return this.db.require("run", previous.id);
    const source = this.db.require("run", input.runId);
    const target = savedTarget(source.manifest);
    const blocked = this.targetAdmissionError(target.kind);
    if (blocked) throw blocked;
    const reason = this.activeRunReason(source);
    if (reason) throw new AppError("invalid_state", reason);
    const failed = { runId: source.id, status: "failed" };
    const results = selectFailed(
      this.db.list("result", failed),
      input.resultIds,
    );
    const resultIds = results.map((r) => r.id);
    if (input.selectionDigest && input.selectionDigest !== digest(resultIds))
      throw new AppError(
        "invalid_state",
        "The failed questions changed. Review the current selection before retrying.",
      );
    const checkAcknowledgment = () => {
      if (
        !input.acknowledgeDuplicateWork &&
        this.requiresAcknowledgment(source, results)
      )
        throw new AppError(
          "duplicate_work_acknowledgment_required",
          "Retrying may duplicate tool or remote work. Acknowledge that risk before continuing.",
        );
    };
    checkAcknowledgment();
    const { questions, evaluator, judge } = source.manifest;
    const questionIds = new Set(results.map((r) => r.questionId));
    await validateLaunchPolicies(
      questions.filter((q) => questionIds.has(q.id)),
      evaluator.settings,
      target.kind,
    );
    const resolved = await this.runtime.resolveTarget(target);
    validateTargetEvidence({
      observation: resolved.capabilities.observation,
      questionIds: [...questionIds],
      evaluator: evaluator.settings,
      judge,
    });
    if (target.kind === "external")
      await this.runtime.externalTargets.retain(target);
    const retry = this.db.transaction(() => {
      const existing = replay();
      if (existing) return this.db.require("run", existing.id);
      const current = this.db.require("run", source.id);
      // Failed slots are final. A concurrent Resume can only add failures.
      if (
        this.isActive(source.id) ||
        (current.intent === "run" && !isTerminal(current.status)) ||
        (input.selectionDigest &&
          this.db.count("result", failed) !== results.length)
      )
        throw new AppError(
          "invalid_state",
          "The original run resumed while retry was being prepared.",
        );
      const blocked = this.targetAdmissionError(target.kind);
      if (blocked) throw blocked;
      // Another retry may have started while resolving the target.
      checkAcknowledgment();
      const record = this.db.insert("run", {
        id: id("run"),
        name: `${source.name} - failed question retry`,
        createdAt: now(),
        updatedAt: now(),
        status: "queued",
        intent: "run",
        manifest: source.manifest,
        retryOf: {
          runId: source.id,
          resultIds,
        },
      });
      for (const result of results)
        this.db.insert("result", {
          id: id("result"),
          runId: record.id,
          questionId: result.questionId,
          repetition: result.repetition,
          status: "pending",
          attemptIds: [],
        });
      this.db.remember(key, requestHash, "run", record.id);
      this.db.append({
        runId: record.id,
        type: "run.retry.created",
        message:
          "Retrying selected failed slots with the original frozen configuration. Original attempts and scores remain unchanged.",
        data: {
          sourceRunId: source.id,
          resultIds,
        },
      });
      return record;
    });
    return retry;
  }
  eligibility(
    run: RunRecord,
    results: ResultRecord[],
    attempts: AttemptSummary[],
  ): NonNullable<RunView["retryEligibility"]> {
    const failed = results.filter((result) => result.status === "failed");
    const reason =
      this.activeRunReason(run) ??
      (!failed.length
        ? "There are no failed question executions. Incorrect answers are not retried."
        : this.targetAdmissionError(savedTarget(run.manifest).kind)?.message);
    const resultIds = failed.map((result) => result.id);
    return {
      available: !reason,
      resultIds,
      selectionDigest: digest(resultIds),
      requiresAcknowledgment: this.requiresAcknowledgment(
        run,
        failed,
        attempts,
      ),
      ...(reason ? { reason } : {}),
    };
  }
  requiresResumeAcknowledgment(
    run: RunRecord,
    results: ResultRecord[],
    attempts: AttemptSummary[],
  ): boolean {
    const unfinished = results.filter(
      (r) => r.status === "interrupted" || r.status === "pending",
    );
    const slots = new Set(unfinished.map((r) => r.id));
    if (
      attempts.some(
        (a) =>
          slots.has(a.resultId) &&
          a.status === "interrupted" &&
          (a.remoteCompletion === "observed" ||
            a.remoteCompletion === "unknown"),
      )
    )
      return true;
    return (
      !!run.retryOf &&
      this.requiresAcknowledgment(run, unfinished, attempts, "resume")
    );
  }
  private requiresAcknowledgment(
    run: RunRecord,
    results: ResultRecord[],
    attempts?: AttemptSummary[],
    operation: "retry" | "resume" = "retry",
  ): boolean {
    if (!results.length) return false;
    const external = savedTarget(run.manifest).kind === "external";
    function unsafe(results: ResultRecord[], attempts: AttemptSummary[]) {
      const safe = new Map<string, string>();
      for (const attempt of attempts) {
        const safety = attempt.failure?.classification?.retrySafety;
        if (
          external
            ? attempt.remoteCompletion === "not-dispatched"
            : safety === "not-started" ||
              safety === "no-side-effects" ||
              (attempt.notDispatched && safety !== "unsafe")
        )
          safe.set(attempt.id, attempt.resultId);
      }
      return results.some(
        (r) =>
          (!r.attemptIds.length &&
            (r.status === "failed" || r.status === "completed")) ||
          r.attemptIds.some((id) => safe.get(id) !== r.id),
      );
    }
    // Resume already accounted for this branch when the linked run was created.
    const checkBranch = operation === "retry";
    if (
      checkBranch &&
      unsafe(results, attempts ?? this.db.attemptSummaries(run.id))
    )
      return true;

    const visited = new Set([run.id]);
    while (run.retryOf) {
      // Linked runs have fresh IDs and can select or reorder repetitions.
      const parent = this.db.get("run", run.retryOf.runId);
      if (!parent || visited.has(parent.id)) return true;
      const linked = new Set(run.retryOf.resultIds);
      const slots = new Set(results.map(slot));
      results = this.db
        .list("result", { runId: parent.id, status: "failed" })
        .filter((r) => linked.has(r.id) && slots.delete(slot(r)));
      if (slots.size) return true;
      run = parent;
      visited.add(run.id);
      if (checkBranch && unsafe(results, this.db.attemptSummaries(run.id)))
        return true;
    }

    // The same slot can be retried from any branch of this family.
    const selected = new Set(results.map(slot));
    for (const id of this.db.linkedRetryIds(run.id)) {
      if (visited.has(id)) continue;
      const related = this.db
        .list("result", { runId: id })
        .filter((r) => selected.has(slot(r)));
      if (!related.length) continue;
      if (
        related.some((r) => r.status === "running") ||
        // A queued retry owns its slots before the scheduler starts its job.
        (this.db.runIntent(id) === "run" &&
          related.some(
            (r) => r.status === "pending" || r.status === "interrupted",
          )) ||
        unsafe(related, this.db.attemptSummaries(id))
      )
        return true;
    }
    return false;
  }
}
