import type { ResearchRecord, ResearchInput } from "../contracts.js";
import type { UsageIncrement } from "./research-usage.js";
import { CostTotal } from "../contracts/cost.js";

// Historical runs can contribute an exact subtotal without rounding it back
// to a floating point number before comparing the entire session.
export type BudgetUsage =
  | UsageIncrement
  | { tokens: bigint | undefined; costUsd: CostTotal }
  | undefined;

export function addBudgetTokens(
  total: bigint | undefined,
  usage: BudgetUsage,
): bigint | undefined {
  if (total === undefined || !usage) return;
  if ("tokens" in usage)
    return typeof usage.tokens === "bigint" ? total + usage.tokens : undefined;
  const { inputTokens, outputTokens } = usage;
  if (
    inputTokens === undefined ||
    outputTokens === undefined ||
    !Number.isInteger(inputTokens) ||
    !Number.isInteger(outputTokens) ||
    inputTokens < 0 ||
    outputTokens < 0
  )
    return;
  // Even two individually safe counts can round when added as numbers.
  return total + BigInt(inputTokens) + BigInt(outputTokens);
}

export type ResearchBudget = Pick<
  ResearchRecord,
  "id" | "createdAt" | "runIds" | "interruptedTurns"
> & {
  configuration: Pick<
    ResearchInput,
    "maxDurationMs" | "maxTotalTokens" | "maxCostUsd" | "maxTargetInvocations"
  >;
};

export const durationBudgetReached = "Research duration budget reached.";

export function researchDeadline(session: ResearchBudget) {
  return Date.parse(session.createdAt) + session.configuration.maxDurationMs;
}

export function remainingResearchMs(
  session: ResearchBudget,
  timestamp = Date.now(),
) {
  return researchDeadline(session) - timestamp;
}

export function researchBudgetReason(
  session: ResearchBudget,
  targetCount: number,
  usage: BudgetUsage[] = [],
  timestamp = Date.now(),
): string | undefined {
  const config = session.configuration;
  if (remainingResearchMs(session, timestamp) <= 0)
    return durationBudgetReached;
  if (targetCount > config.maxTargetInvocations)
    return "Target invocation budget reached.";
  if (config.maxTotalTokens === undefined && config.maxCostUsd === undefined)
    return undefined;
  if ((session.interruptedTurns ?? 0) > 0)
    return "An interrupted researcher turn has unknown usage; the configured spending budget cannot be enforced.";

  if (config.maxTotalTokens !== undefined) {
    let tokens: bigint | undefined = 0n;
    for (const value of usage) {
      tokens = addBudgetTokens(tokens, value);
      if (tokens === undefined)
        return "Token usage is unavailable; the configured token budget cannot be enforced.";
    }
    if (tokens >= config.maxTotalTokens) return "Token budget reached.";
  }
  if (config.maxCostUsd !== undefined) {
    const cost = new CostTotal();
    for (const report of usage) cost.add(report?.costUsd);
    const reached = cost.reaches(config.maxCostUsd);
    if (reached === undefined)
      return "Cost usage is unavailable; the configured cost budget cannot be enforced.";
    if (reached) return "Cost budget reached.";
  }
  return undefined;
}
