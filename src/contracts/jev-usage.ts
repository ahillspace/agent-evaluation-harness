import { z } from "zod";
import type { Json, UsageReport } from "../contracts.js";
import { tokenCostUsd } from "./cost.js";

export const maxJevHttpAttempts = 4;
export const noJevUsage = { inputTokens: 0, outputTokens: 0, costUsd: 0 };
export const jevPricing = {
  model: "jev-1.13.0",
  inputUsdPerMillion: 0.042,
  outputUsdPerMillion: 0,
  source: "https://docs.typesafe.ai/models",
  basis: "reported_tokens",
} as const;

const tokenCount = z.number().int().nonnegative();
export function jevReportedUsage(response: Json): UsageReport["usage"] {
  if (!response || typeof response !== "object" || Array.isArray(response))
    return;
  const usage = response.usage;
  // Rejections can omit usage entirely. Supplied but invalid counts must
  // still contribute an unknown report to admission and observation.
  if (usage == null) return;
  if (typeof usage !== "object" || Array.isArray(usage)) return {};
  const input = tokenCount.safeParse(usage.input_tokens);
  const output = tokenCount.safeParse(usage.output_tokens);
  return {
    ...(input.success ? { inputTokens: input.data } : {}),
    ...(output.success ? { outputTokens: output.data } : {}),
    ...(response.model === jevPricing.model && input.success && output.success
      ? { costUsd: tokenCostUsd(input.data, jevPricing.inputUsdPerMillion) }
      : {}),
  };
}

// Only complete reports can enforce a spending limit. Keep partial reports
// separate so observation can still show each known subtotal.
export function jevTokenTotals(reports: UsageReport[]) {
  // Explicit rejections can leave no chargeable attempts. An unresolved
  // dispatch contributes an empty report instead and keeps totals unknown.
  if (!reports.length) return { usage: noJevUsage, usageReports: undefined };
  let inputTokens = 0,
    outputTokens = 0;
  let priced = true;
  for (const { usage } of reports) {
    if (usage?.inputTokens === undefined || usage.outputTokens === undefined)
      return { usageReports: reports, usage: undefined };
    inputTokens += usage.inputTokens;
    outputTokens += usage.outputTokens;
    if (usage.costUsd === undefined) priced = false;
  }
  // Only the pinned model above can contribute priced reports. Price the
  // combined count once, including when recovering a checkpoint.
  return {
    usageReports: undefined,
    ...(priced ? { pricing: jevPricing } : {}),
    usage: {
      inputTokens,
      outputTokens,
      ...(priced
        ? { costUsd: tokenCostUsd(inputTokens, jevPricing.inputUsdPerMillion) }
        : {}),
    },
  };
}
