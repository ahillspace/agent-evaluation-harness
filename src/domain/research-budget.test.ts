import { expect, it } from "vitest";
import { CostTotal } from "../contracts/cost.js";
import {
  researchBudgetReason,
  type ResearchBudget,
} from "./research-budget.js";
import { researcherUsage } from "./research-usage.js";

function session(): ResearchBudget {
  return {
    id: "research",
    createdAt: new Date().toISOString(),
    configuration: {
      maxTotalTokens: 100,
      maxTargetInvocations: 1,
      maxDurationMs: 60000,
    },
    runIds: ["run"],
  };
}

const attemptUsage = { inputTokens: 10, outputTokens: 10 };
it("does not charge a new Codex response as free when cumulative tokens repeat", () => {
  const turns = [10, 10, 14].map((inputTokens) => ({
    usageScope: "conversation",
    usage: { inputTokens, outputTokens: 5, cachedInputTokens: 2 },
  }));
  const { budget, increments } = researcherUsage("codex", turns);
  expect(researchBudgetReason(session(), 0, budget)).toMatch(/unavailable/);
  expect(increments[1]?.inputTokens).toBeUndefined();
  expect(increments[1]?.outputTokens).toBeUndefined();
  expect(increments[1]?.cachedInputTokens).toBeUndefined();
  expect(increments[2]).toEqual({
    inputTokens: 4,
    outputTokens: 0,
    cachedInputTokens: 0,
  });
  expect(turns[1]!.usage.inputTokens).toBe(10);
});
it("counts cumulative researcher usage once and includes independent judge usage", () => {
  const value = session();
  const { budget } = researcherUsage(
    "codex",
    [30, 60].map((inputTokens) => ({
      usageScope: "conversation",
      usage: { inputTokens, outputTokens: 0 },
    })),
  );
  expect(
    researchBudgetReason(value, 1, [attemptUsage, ...budget]),
  ).toBeUndefined();
  expect(
    researchBudgetReason(value, 1, [
      attemptUsage,
      ...budget,
      { inputTokens: 20, outputTokens: 0 },
    ]),
  ).toContain("Token budget");
});

it("rejects unknown spending and reserves each physical attempt", () => {
  const value = session();
  expect(researchBudgetReason(value, 2, [attemptUsage])).toContain(
    "invocation budget",
  );
  expect(researchBudgetReason(value, 1, [attemptUsage, undefined])).toContain(
    "unavailable",
  );
  value.interruptedTurns = 1;
  expect(researchBudgetReason(value, 1, [attemptUsage])).toContain(
    "interrupted researcher",
  );
});

it("compares costs at exact decimal limits without rounding away subcent differences", () => {
  const value = session();
  value.configuration.maxTotalTokens = undefined;
  value.configuration.maxCostUsd = 0.8;
  const check = (costUsd: number) =>
    researchBudgetReason(value, 0, [{ costUsd: 0.1 }, { costUsd }]);
  expect(check(0.7)).toMatch(/Cost budget/);
  expect(check(0.699999)).toBeUndefined();
  expect(check(0.700001)).toMatch(/Cost budget/);
});

it("rejects decreasing cumulative counters only for constrained fields", () => {
  const value = session();
  const check = (costUsd: number) => {
    const reports = [
      { inputTokens: 10, costUsd: 0.2 },
      { inputTokens: 9, costUsd },
    ].map((usage) => ({
      usageScope: "conversation",
      usage: { ...usage, outputTokens: 1 },
    }));
    return researchBudgetReason(
      value,
      0,
      researcherUsage("codex", reports).budget,
    );
  };
  expect(check(0.3)).toMatch(/unavailable/);
  value.configuration.maxTotalTokens = undefined;
  value.configuration.maxCostUsd = 1;
  expect(check(0.3)).toBeUndefined();
  expect(check(0.1)).toMatch(/unavailable/);
});

it("charges cumulative Claude costs once with per-turn token counts", () => {
  const value = session();
  value.configuration.maxCostUsd = 0.0006;
  const { budget } = researcherUsage(
    "claude",
    [0.000255, 0.00051].map((costUsd) => ({
      usageScope: "turn",
      usage: { ...attemptUsage, costUsd },
    })),
  );
  expect(researchBudgetReason(value, 0, budget)).toBeUndefined();
  expect(
    researchBudgetReason(value, 1, [
      ...budget,
      { ...attemptUsage, costUsd: 0.00009 },
    ]),
  ).toMatch(/Cost budget/);
});

it("preserves exact and unknown historical subtotals across later admissions", () => {
  const value = session();
  value.configuration.maxTotalTokens = undefined;
  value.configuration.maxCostUsd = 0.8;
  const subtotal = new CostTotal();
  subtotal.add(0.7999999999999999);
  subtotal.add(9e-17);
  const check = (costUsd: number) =>
    researchBudgetReason(value, 1, [{ costUsd: subtotal }, { costUsd }]);
  // The exact subtotal is below the limit even though a number would round up.
  expect(check(0)).toBeUndefined();
  expect(check(1e-17)).toBe("Cost budget reached.");
  expect(check(0)).toBeUndefined();
  subtotal.add(undefined);
  expect(check(1)).toContain("unavailable");
});

it("compares large token totals exactly in any report order", () => {
  const value = session();
  value.configuration.maxTotalTokens = 2 ** 53 + 2;
  for (let position = 0; position < 4; position++) {
    const reports = [1, 1, 1].map((outputTokens) => ({
      inputTokens: 0,
      outputTokens,
    }));
    reports.splice(position, 0, {
      inputTokens: Number.MAX_SAFE_INTEGER,
      outputTokens: 0,
    });
    expect(researchBudgetReason(value, 0, reports)).toBe(
      "Token budget reached.",
    );
  }
  value.configuration.maxTotalTokens = 2 ** 53 + 4;
  expect(
    researchBudgetReason(value, 0, [
      { inputTokens: Number.MAX_SAFE_INTEGER, outputTokens: 4 },
    ]),
  ).toBeUndefined();
});

it("treats invalid token counts as unavailable even after reaching the ceiling", () => {
  for (const outputTokens of [undefined, -1, 0.5, Number.NaN, Infinity])
    expect(
      researchBudgetReason(session(), 0, [
        { inputTokens: 100, outputTokens: 0 },
        { inputTokens: 1, outputTokens },
      ]),
    ).toContain("unavailable");
});
