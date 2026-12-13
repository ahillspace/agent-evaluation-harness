import { CostTotal } from "../contracts/cost.js";
import type { TargetOutput } from "../contracts.js";
import { codexUsageMissing } from "../contracts/harnesses.js";

type Usage = TargetOutput["usage"];

// A difference may need more digits than either cumulative report.
export type UsageIncrement = Omit<NonNullable<Usage>, "costUsd"> & {
  costUsd?: number | CostTotal;
};

/**
 * Claude reports per-turn tokens but conversation-wide cost, including on
 * older records marked "turn". Keep raw counters intact for resume. Attribute
 * differences to individual runs and charge the last total once for budgets
 * so subtracting and summing decimal costs cannot change a spending decision.
 */
export function researcherUsage(
  harness: string,
  turns: readonly { usage?: Usage; usageScope?: string }[],
) {
  const increments = turns.map<UsageIncrement | undefined>(
    ({ usage }) => usage && { ...usage },
  );
  const budget = turns.map(({ usage }) => usage && { ...usage });
  for (const key of [
    "inputTokens",
    "outputTokens",
    "cachedInputTokens",
    "costUsd",
  ] as const) {
    let previous: number | undefined = 0;
    let highest = 0;
    let last: Usage;
    for (const [index, turn] of turns.entries()) {
      const current = turn.usage?.[key];
      const increment = increments[index];
      const charge = budget[index];
      // Codex repeats the previous totals when a resumed generation omits
      // usage. Keep that baseline for the next turn and preserve separate cost.
      const prior = turns[index - 1]?.usage;
      if (
        harness === "codex" &&
        key !== "costUsd" &&
        turn.usage &&
        (codexUsageMissing(turn.usage.inputTokens, turn.usage.outputTokens) ||
          (turn.usageScope === "conversation" &&
            turn.usage.inputTokens !== undefined &&
            turn.usage.outputTokens !== undefined &&
            turn.usage.inputTokens === prior?.inputTokens &&
            turn.usage.outputTokens === prior?.outputTokens))
      ) {
        if (increment) delete increment[key];
        if (charge) delete charge[key];
        continue;
      }
      if (
        turn.usageScope !== "conversation" &&
        !(harness === "claude" && key === "costUsd")
      )
        continue;
      if (current === undefined || current < highest) {
        if (increment) delete increment[key];
        if (charge) delete charge[key];
        previous = undefined;
        continue;
      }
      if (increment) {
        if (previous === undefined) delete increment[key];
        else if (key === "costUsd")
          increment.costUsd = CostTotal.difference(current, previous);
        else increment[key] = current - previous;
      }
      if (last) last[key] = 0;
      last = charge;
      highest = previous = current;
    }
  }
  return { increments, budget };
}
