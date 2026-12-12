import type {
  AttemptSummary,
  TargetSnapshot,
  RuntimePort,
  UsageReport,
} from "../contracts.js";
import { CostTotal } from "../contracts/cost.js";
import {
  codexUsageMissing,
  recordedGenerationUsage,
} from "../contracts/harnesses.js";
import { savedTarget } from "../contracts/targets.js";
import type { BudgetUsage } from "../domain/research-budget.js";
import { Database } from "../storage/database.js";

/** A cache-read count is a valid breakdown only when it is part of the reported input. */
function validCacheRead(usage: UsageReport["usage"]): boolean {
  const input = usage?.inputTokens,
    cache = usage?.cachedInputTokens;
  return (
    typeof input === "number" &&
    Number.isSafeInteger(input) &&
    input >= 0 &&
    typeof cache === "number" &&
    Number.isSafeInteger(cache) &&
    cache >= 0 &&
    cache <= input
  );
}

// Leave room for a whole research session (baseline plus up to 100 candidates).
const legacyRunLimit = 128;

type AttemptUsage = Pick<AttemptSummary, "id" | "runId" | "status" | "usage">;

function remember<T>(
  cache: Map<string, T>,
  id: string,
  value: T,
  limit: number,
) {
  cache.delete(id);
  cache.set(id, value);
  if (cache.size > limit) cache.delete(cache.keys().next().value!);
}

function subtotal(rows: AttemptUsage[]) {
  const costUsd = new CostTotal();
  let inputTokens = 0,
    outputTokens = 0,
    tokensKnown = true;
  for (const { usage } of rows) {
    costUsd.add(usage?.costUsd);
    if (usage?.inputTokens === undefined || usage.outputTokens === undefined)
      tokensKnown = false;
    else {
      inputTokens += usage.inputTokens;
      outputTokens += usage.outputTokens;
    }
  }
  return {
    count: rows.length,
    usage: { costUsd, ...(tokensKnown ? { inputTokens, outputTokens } : {}) },
  };
}

/** Project bounded provider usage events without changing sealed evidence. */
export class UsageProjection {
  private readonly settled = new Map<
    string,
    NonNullable<UsageReport["usage"]>
  >();
  // Keep only compact subtotals for sealed pre-v6 OpenCode attempts.
  private readonly legacyTotals = new Map<
    string,
    ReturnType<typeof subtotal>
  >();
  constructor(
    private readonly db: Database,
    private readonly normalize?: RuntimePort["normalizeRecordedUsage"],
  ) {}

  attempts(
    { id: runId, manifest }: { id: string; manifest: TargetSnapshot },
    { recoverEvents = true } = {},
  ): AttemptSummary[] {
    const target = savedTarget(manifest);
    const rows = this.db.attemptSummaries(runId);
    if (target.kind !== "managed") return rows;
    if (target.agent.harness === "codex") this.projectCodexUsage(rows, runId);
    if (!recoverEvents) return rows;
    const legacy = this.db.legacyOpenCodeAttempts([runId]);
    this.recoverRows(rows, target.agent.harness, legacy);
    return rows;
  }

  researchAttemptUsage(runIds: string[], checkCost: boolean) {
    const reports: BudgetUsage[] = [];
    const cached: string[] = [],
      uncached: string[] = [];
    let count = 0;
    for (const id of new Set(runIds)) {
      const total = this.legacyTotals.get(id);
      if (!total) {
        uncached.push(id);
        continue;
      }
      remember(this.legacyTotals, id, total, legacyRunLimit);
      cached.push(id);
      reports.push(total.usage);
      count += total.count;
    }
    const rows = this.db.researchAttemptUsage(runIds, cached);
    this.projectCodexUsage(rows);
    const legacy = this.db.legacyOpenCodeAttempts(checkCost ? uncached : []);
    const groups = new Map<string, AttemptUsage[]>();
    for (const row of rows) {
      if (!legacy.has(row.id)) {
        if (row.status !== "running") reports.push(row.usage);
        continue;
      }
      const group = groups.get(row.runId);
      if (group) group.push(row);
      else groups.set(row.runId, [row]);
    }
    for (const [id, group] of groups) {
      this.recoverRows(group, "opencode", legacy);
      // Recovery may still seal a historical attempt. Read the group again
      // until all its charges are final.
      if (group.some((row) => row.status === "running")) {
        for (const row of group)
          if (row.status !== "running") reports.push(row.usage);
        continue;
      }
      const total = subtotal(group);
      reports.push(total.usage);
      remember(this.legacyTotals, id, total, legacyRunLimit);
    }
    return { count: count + rows.length, reports };
  }

  // Old CLI reports can contain synthesized zeroes. For mixed research runs,
  // only look up the harness for runs with potentially affected attempts.
  private projectCodexUsage(rows: AttemptUsage[], codexRunId?: string) {
    const empty = rows.filter(
      ({ usage, status }) =>
        status !== "running" &&
        codexUsageMissing(usage?.inputTokens, usage?.outputTokens),
    );
    if (!empty.length) return;
    const codexRuns = codexRunId
      ? new Set([codexRunId])
      : this.db.managedRunIds(
          [...new Set(empty.map((row) => row.runId))],
          "codex",
        );
    for (const row of empty) {
      if (!codexRuns.has(row.runId)) continue;
      // A completed Codex turn can still fail the target contract, e.g. by
      // omitting submit_answer. A rejected request has no completion marker.
      if (row.status === "completed" || this.db.hasAttemptUsageEvent(row.id))
        row.usage = recordedGenerationUsage("codex", row.usage);
    }
  }

  private recoverRows(
    rows: AttemptUsage[],
    harness: string,
    legacy: Set<string>,
  ) {
    if (!this.normalize) return;
    // Consume cache hits before misses can evict them during long scans.
    const missing: AttemptUsage[] = [];
    for (const row of rows) {
      const { id, usage, status } = row;
      if (!usage || status === "running") continue;
      if (
        harness !== "codex" &&
        usage.cachedInputTokens !== undefined &&
        (!legacy.has(id) || usage.costUsd === undefined)
      )
        continue;
      const projected = this.settled.get(id);
      if (projected) {
        remember(this.settled, id, projected, 1000);
        row.usage = projected;
      } else missing.push(row);
    }
    for (const row of missing) {
      const { id, usage } = row;
      if (!usage) continue;
      const legacyCost = legacy.has(id) ? usage.costUsd : undefined;
      const events = this.db.attemptUsageEvents(id);
      const recovered = events && this.normalize(harness, events, legacyCost);
      const matches =
        recovered &&
        recovered.inputTokens === usage.inputTokens &&
        recovered.outputTokens === usage.outputTokens;
      if (matches && recovered.cacheConflict) {
        const { cachedInputTokens: _invalid, ...inclusive } = usage;
        row.usage = inclusive;
      } else if (
        matches &&
        validCacheRead(recovered) &&
        (usage.cachedInputTokens === undefined ||
          usage.cachedInputTokens === recovered.cachedInputTokens)
      )
        row.usage = {
          ...usage,
          cachedInputTokens: recovered.cachedInputTokens,
          ...(legacyCost !== undefined && recovered.costUsd !== undefined
            ? { costUsd: recovered.costUsd }
            : {}),
        };
      remember(this.settled, id, row.usage ?? usage, 1000);
    }
  }
}
