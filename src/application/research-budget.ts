import type { ResearchTurn, RunRecord } from "../contracts.js";
import { researcherUsage } from "../domain/research-usage.js";
import {
  durationBudgetReached,
  remainingResearchMs,
  researchBudgetReason,
  type ResearchBudget,
} from "../domain/research-budget.js";
import type { UsageProjection } from "./usage-projection.js";
import { Database } from "../storage/database.js";

export function checkResearchBudget(
  db: Database,
  usage: UsageProjection,
  session: ResearchBudget,
  additionalTargets = 0,
  additionalRunId?: string,
  receivedTurn?: ResearchTurn,
): string | undefined {
  const runIds = additionalRunId
    ? [...new Set([...session.runIds, additionalRunId])]
    : session.runIds;
  const { maxCostUsd, maxTotalTokens } = session.configuration;
  if (maxCostUsd === undefined && maxTotalTokens === undefined)
    return researchBudgetReason(
      session,
      db.researchTargetCount(runIds) + additionalTargets,
    );

  // Include settled physical calls even while the same judgment awaits
  // another attempt. Outstanding calls have no charge to check yet.
  const attempts = usage.researchAttemptUsage(runIds, maxCostUsd !== undefined);
  const researcher = db.researchUsage(session.id);
  // The decision and the turn that incurred this usage are saved together.
  const turns = receivedTurn
    ? [...researcher.turns, receivedTurn]
    : researcher.turns;
  return researchBudgetReason(session, attempts.count + additionalTargets, [
    ...attempts.reports,
    ...db.settledResearchJudgeUsage(runIds),
    ...researcherUsage(researcher.harness, turns).budget,
  ]);
}

export function researchJudgeAdmission(
  db: Database,
  usage: UsageProjection,
  run: RunRecord,
) {
  const { timeoutMs } = run.manifest.limits;
  if (!run.researchSessionId) return { timeoutMs };
  const session = db.researchBudget(run.researchSessionId);
  const reason = checkResearchBudget(db, usage, session, 0, run.id);
  const remaining = remainingResearchMs(session);
  return {
    timeoutMs: Math.min(timeoutMs, Math.max(1, remaining)),
    reason: reason ?? (remaining <= 0 ? durationBudgetReached : undefined),
  };
}
