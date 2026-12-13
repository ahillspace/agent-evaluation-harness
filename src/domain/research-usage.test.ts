import { expect, it } from "vitest";
import { CostTotal } from "../contracts/cost.js";
import { researcherUsage, type UsageIncrement } from "./research-usage.js";

function numericUsage(usage: UsageIncrement | undefined) {
  return usage?.costUsd instanceof CostTotal
    ? { ...usage, costUsd: usage.costUsd.value() }
    : usage;
}

it("charges Claude's cumulative cost once and keeps its per-turn tokens", () => {
  const turns = [0.000255, 0.00051].map((costUsd) => ({
    usageScope: "turn",
    usage: { inputTokens: 10, outputTokens: 15, cachedInputTokens: 3, costUsd },
  }));
  const { increments, budget } = researcherUsage("claude", turns);
  expect(increments.map(numericUsage)).toEqual([
    turns[0]!.usage,
    turns[0]!.usage,
  ]);
  expect(budget).toEqual([{ ...turns[0]!.usage, costUsd: 0 }, turns[1]!.usage]);
  expect(turns[1]!.usage.costUsd).toBe(0.00051);
  expect(researcherUsage("opencode", turns).increments).toEqual(
    turns.map((t) => t.usage),
  );
});

it("keeps missing and decreasing cumulative fields unknown without losing other usage", () => {
  const turns = [10, 8, undefined, 18, 24].map((inputTokens, i) => ({
    usageScope: "conversation",
    usage: { inputTokens, outputTokens: i + 1, costUsd: 0.1 },
  }));
  const { increments, budget } = researcherUsage("codex", turns);
  expect(increments.map((v) => v?.inputTokens)).toEqual([
    10,
    undefined,
    undefined,
    undefined,
    6,
  ]);
  expect(increments.map((v) => v?.outputTokens)).toEqual([1, 1, 1, 1, 1]);
  expect(budget.map((v) => v?.inputTokens)).toEqual([
    0,
    undefined,
    undefined,
    0,
    24,
  ]);
  expect(budget.map((v) => v?.costUsd)).toEqual([0, 0, 0, 0, 0.1]);
});

it("leaves missing and decreasing cumulative charges unknown while retaining per-turn tokens", () => {
  const turns = [0.03, 0.01, 0.05, undefined, 0.06, 0.08].map((costUsd) => ({
    usage: { inputTokens: 5, costUsd },
  }));
  const { increments, budget } = researcherUsage("claude", turns);
  expect(increments.map((item) => numericUsage(item)?.costUsd)).toEqual([
    0.03,
    undefined,
    undefined,
    undefined,
    undefined,
    0.02,
  ]);
  expect(budget.map((item) => item?.costUsd)).toEqual([
    0,
    undefined,
    0,
    undefined,
    0,
    0.08,
  ]);
  expect(increments.every((item) => item?.inputTokens === 5)).toBe(true);
});
