import type {
  AssessmentPass,
  AgentConfig,
  AttemptSummary,
  CoveredCount,
  Distribution,
  PromptTokenClasses,
  ProviderActivity,
  RunMetrics,
  RunPerformance,
  RuntimePort,
  ToolErrorCounts,
  ToolErrorKind,
  ToolMetrics,
  ToolSource,
} from "../contracts.js";
import { savedTarget } from "../contracts/targets.js";
import { Database } from "../storage/database.js";
import { runPerformance } from "./performance.js";
import type { RunEvidence } from "./runs.js";

/** Settled attempts never change, so their projected activity is kept up to this many attempts. */
const settledLimit = 20_000;

type AttemptUsage = AttemptSummary["usage"];

interface AttemptTool {
  name: string;
  server?: string;
  source: ToolSource;
  error?: ToolErrorKind;
}

/** What one settled attempt's sealed transcript establishes. */
interface AttemptActivity {
  /** Token evidence, present only when the transcript reconciles with the attempt's sealed usage. */
  reconciled?: {
    classes: PromptTokenClasses;
    modelCalls?: number;
    firstCallContext?: number;
    peakCallContext?: number;
    warmStart?: boolean;
  };
  tools?: AttemptTool[];
}

const mcpErrorPrefix = /^MCP error -?\d+:\s*/;

/** Classifies a tool error so schema, credential, and query failures of the tool under test stay distinct. */
export function toolErrorKind(
  source: ToolSource,
  error: string,
): ToolErrorKind {
  if (source === "harness") return "other";
  const text = error.replace(mcpErrorPrefix, "");
  if (/^(Input validation error|Unrecognized arguments)\b/.test(text))
    return "validation";
  if (/authenticat|unauthori[sz]ed/i.test(text)) return "authentication";
  return "query";
}

const tokenCount = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;

function sealedCacheRead(usage: AttemptUsage, harness?: string) {
  const input = tokenCount(usage?.inputTokens),
    cached = tokenCount(usage?.cachedInputTokens);
  // Claude reports reads separately from new input and cache creation.
  if (harness === "claude" && usage?.inputTokens === undefined) return cached;
  return input !== undefined && cached !== undefined && cached <= input
    ? cached
    : undefined;
}

function context(
  call: NonNullable<ProviderActivity["modelCalls"]>[number] | undefined,
) {
  if (call?.inputTokens !== undefined) return tokenCount(call.inputTokens);
  return call?.newInputTokens !== undefined &&
    call.cacheWriteTokens !== undefined &&
    call.cacheReadTokens !== undefined
    ? call.newInputTokens + call.cacheWriteTokens + call.cacheReadTokens
    : undefined;
}

/**
 * Token evidence from a transcript counts only when its prompt classes sum to
 * the sealed input and its output matches the sealed output, so a truncated or
 * unrelated transcript never contradicts the sealed usage.
 */
function reconcile(
  activity: ProviderActivity,
  usage: AttemptUsage,
): AttemptActivity["reconciled"] {
  const { outputTokens, ...classes } = activity.tokens;
  const input = tokenCount(usage?.inputTokens);
  const prompt =
    (classes.newInputTokens ?? 0) +
    (classes.cacheWriteTokens ?? 0) +
    (classes.cacheReadTokens ?? 0);
  if (
    input === undefined ||
    prompt !== input ||
    outputTokens === undefined ||
    outputTokens !== usage?.outputTokens
  )
    return undefined;
  const records = activity.modelCalls;
  // A final usage result can survive without all individual call records.
  // Keep its token classes, but never turn missing call evidence into zero.
  const complete =
    records?.length &&
    records.reduce(
      (sum, call) =>
        sum +
        (call.inputTokens ??
          (call.newInputTokens ?? 0) +
            (call.cacheWriteTokens ?? 0) +
            (call.cacheReadTokens ?? 0)),
      0,
    ) === input &&
    Object.entries(classes).every(
      ([key, total]) =>
        records.every(
          (call) => call[key as keyof PromptTokenClasses] !== undefined,
        ) &&
        records.reduce(
          (sum, call) => sum + call[key as keyof PromptTokenClasses]!,
          0,
        ) === total,
    );
  const calls = complete ? records : undefined;
  const contexts = (calls ?? []).flatMap((call) => context(call) ?? []);
  const firstRead = calls?.[0]?.cacheReadTokens;
  return {
    classes,
    ...(calls ? { modelCalls: calls.length } : {}),
    ...(context(calls?.[0]) === undefined
      ? {}
      : { firstCallContext: context(calls?.[0]) }),
    ...(contexts.length
      ? { peakCallContext: contexts.reduce((a, b) => Math.max(a, b)) }
      : {}),
    ...(firstRead === undefined ? {} : { warmStart: firstRead > 0 }),
  };
}

function attemptActivity(
  activity: ProviderActivity,
  usage: AttemptUsage,
): AttemptActivity {
  const reconciled = reconcile(activity, usage);
  return {
    ...(reconciled ? { reconciled } : {}),
    ...(activity.tools
      ? {
          tools: activity.tools.map((tool) => ({
            name: tool.name,
            ...(tool.server === undefined ? {} : { server: tool.server }),
            source: tool.source,
            ...(tool.error === undefined
              ? {}
              : { error: toolErrorKind(tool.source, tool.error) }),
          })),
        }
      : {}),
  };
}

type Observed<T> = { pending: boolean; value: T | undefined };

function covered(entries: Observed<number>[]): CoveredCount {
  let total = 0,
    reported = 0,
    missing = 0,
    pending = 0;
  for (const entry of entries)
    if (entry.value !== undefined) {
      total += entry.value;
      reported++;
    } else if (entry.pending) pending++;
    else missing++;
  return {
    value: reported || entries.length === 0 ? total : null,
    coverage: { reported, missing, pending },
  };
}

function median(sorted: number[]) {
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2
    ? sorted[middle]!
    : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

/** Mean, median, nearest-rank 90th percentile, and maximum. */
export function distribution(values: number[]): Distribution {
  if (!values.length)
    return { mean: null, median: null, p90: null, maximum: null, measured: 0 };
  const sorted = [...values].sort((a, b) => a - b);
  return {
    mean: sorted.reduce((sum, value) => sum + value, 0) / sorted.length,
    median: median(sorted),
    p90: sorted[Math.ceil(0.9 * sorted.length) - 1]!,
    maximum: sorted[sorted.length - 1]!,
    measured: sorted.length,
  };
}

const noErrors = (): ToolErrorCounts => ({
  validation: 0,
  authentication: 0,
  query: 0,
  other: 0,
});

function tools(
  activities: Observed<AttemptActivity>[],
  agent?: AgentConfig,
): RunMetrics["tools"] {
  const byTool = new Map<string, ToolMetrics>();
  const errors = noErrors();
  const coverage: RunMetrics["tools"]["coverage"] = {
    reported: 0,
    missing: 0,
    pending: 0,
  };
  if (agent?.harness === "codex" && agent.settings.codeMode !== false)
    coverage.excludesStandaloneCode = true;
  for (const { pending, value } of activities) {
    if (!value?.tools) {
      if (pending) coverage.pending++;
      else coverage.missing++;
      continue;
    }
    coverage.reported++;
    for (const tool of value.tools) {
      const key = JSON.stringify([tool.source, tool.server, tool.name]);
      const metrics = byTool.get(key) ?? {
        name: tool.name,
        ...(tool.server === undefined ? {} : { server: tool.server }),
        source: tool.source,
        calls: 0,
        errors: noErrors(),
      };
      metrics.calls++;
      if (tool.error) {
        metrics.errors[tool.error]++;
        errors[tool.error]++;
      }
      byTool.set(key, metrics);
    }
  }
  const sorted = [...byTool.values()].sort(
    (a, b) =>
      (a.source === b.source ? 0 : a.source === "connection" ? -1 : 1) ||
      b.calls - a.calls ||
      a.name.localeCompare(b.name) ||
      (a.server ?? "").localeCompare(b.server ?? ""),
  );
  const calls = (source: ToolSource) =>
    sorted
      .filter((tool) => tool.source === source)
      .reduce((sum, tool) => sum + tool.calls, 0);
  return {
    byTool: sorted,
    connectionCalls: calls("connection"),
    harnessCalls: calls("harness"),
    errors,
    coverage,
  };
}

/** Projects the run metric catalog from sealed attempt evidence without changing it. */
export class RunMetricsProjection {
  private readonly settled = new Map<string, AttemptActivity | null>();
  constructor(
    private readonly db: Database,
    private readonly summarize?: RuntimePort["summarizeActivity"],
  ) {}

  project(
    evidence: RunEvidence,
    pass?: Pick<AssessmentPass, "id" | "name" | "coverage">,
  ): { performance: RunPerformance; metrics: RunMetrics } {
    const { run } = evidence;
    const attempts = evidence.attempts.filter((a) => !a.notDispatched);
    const performance = runPerformance(this.db, evidence);
    const target = savedTarget(run.manifest);
    const agent = target.kind === "managed" ? target.agent : undefined;
    // Snapshot hits before a miss can evict the next attempt in this scan.
    const cached = attempts.map((attempt) => this.settled.get(attempt.id));
    const activities = attempts.map((attempt, index) => ({
      pending: attempt.status === "running",
      value:
        attempt.status === "running"
          ? undefined
          : this.activity(attempt, agent, cached[index]),
    }));
    const per = <T>(
      read: (
        attempt: AttemptSummary,
        activity?: AttemptActivity,
      ) => T | undefined,
    ): Observed<T>[] =>
      attempts.map((attempt, index) => ({
        pending: activities[index]!.pending,
        value: read(attempt, activities[index]!.value),
      }));
    const classes = (key: keyof PromptTokenClasses) =>
      covered(per((_, activity) => activity?.reconciled?.classes[key]));
    const input = (attempt: AttemptSummary) =>
      tokenCount(attempt.usage?.inputTokens);
    const output = (attempt: AttemptSummary) =>
      tokenCount(attempt.usage?.outputTokens);
    const reconciled = activities.flatMap(
      (activity) => activity.value?.reconciled ?? [],
    );
    const firstCalls = reconciled.flatMap((r) => r.firstCallContext ?? []);
    const peaks = reconciled.flatMap((r) => r.peakCallContext ?? []);
    const warm = reconciled.flatMap((r) => r.warmStart ?? []);
    const slots = new Map<string, AttemptSummary[]>();
    for (const attempt of attempts)
      slots.set(attempt.resultId, [
        ...(slots.get(attempt.resultId) ?? []),
        attempt,
      ]);
    const perQuestion = [...slots.values()].flatMap((slot) =>
      slot.every(
        (attempt) =>
          attempt.status !== "running" && input(attempt) !== undefined,
      )
        ? [slot.reduce((sum, attempt) => sum + input(attempt)!, 0)]
        : [],
    );
    const full = (attempt: AttemptSummary) =>
      attempt.finishedAt
        ? Date.parse(attempt.finishedAt) - Date.parse(attempt.startedAt)
        : undefined;
    const completed = attempts.filter(
      (attempt) => attempt.status === "completed" && attempt.finishedAt,
    );
    return {
      performance,
      metrics: {
        outcome: pass
          ? {
              passId: pass.id,
              name: pass.name,
              correct: pass.coverage.correct,
              judged: pass.coverage.judged,
              eligible: pass.coverage.eligible,
            }
          : null,
        tokens: {
          input: covered(per(input)),
          newInput: classes("newInputTokens"),
          cacheWrite: classes("cacheWriteTokens"),
          cacheRead: covered(
            per(
              (attempt, activity) =>
                activity?.reconciled?.classes.cacheReadTokens ??
                sealedCacheRead(attempt.usage, agent?.harness),
            ),
          ),
          output: covered(per(output)),
          total: covered(
            per((attempt) => {
              const prompt = input(attempt),
                completion = output(attempt);
              return prompt === undefined || completion === undefined
                ? undefined
                : prompt + completion;
            }),
          ),
          modelCalls: covered(
            per((_, activity) => activity?.reconciled?.modelCalls),
          ),
          inputPerQuestion: distribution(perQuestion),
          firstCallContext: {
            median: firstCalls.length
              ? median([...firstCalls].sort((a, b) => a - b))
              : null,
            measured: firstCalls.length,
          },
          peakCallContext: peaks.length
            ? peaks.reduce((a, b) => Math.max(a, b))
            : null,
          warmStarts: {
            sessions: warm.filter(Boolean).length,
            measured: warm.length,
          },
        },
        tools: tools(activities, agent),
        time: {
          durationMs: performance.durationMs,
          answerAfterStartupMs: distribution(
            attempts.flatMap((attempt) => attempt.answerAfterStartupMs ?? []),
          ),
          fullAttemptMs: distribution(
            completed.map((attempt) => full(attempt)!),
          ),
          startupMs: distribution(
            completed.flatMap((attempt) =>
              attempt.answerAfterStartupMs === undefined
                ? []
                : [full(attempt)! - attempt.answerAfterStartupMs],
            ),
          ),
        },
        reliability: {
          attempts: performance.attempts,
          retries: performance.retries,
          answered: performance.answered,
          failures: performance.failures,
          interrupted: attempts.filter(
            (attempt) => attempt.status === "interrupted",
          ).length,
        },
        researcher: performance.researcher,
        judges: performance.judge,
      },
    };
  }

  private activity(
    attempt: AttemptSummary,
    agent: AgentConfig | undefined,
    value: AttemptActivity | null | undefined,
  ): AttemptActivity | undefined {
    if (agent === undefined || !this.summarize) return undefined;
    if (value === undefined) {
      const transcript = this.db.attemptTranscript(attempt.id);
      const provider =
        transcript === undefined
          ? undefined
          : this.summarize(agent.harness, transcript, agent.connections);
      value = provider ? attemptActivity(provider, attempt.usage) : null;
    } else this.settled.delete(attempt.id);
    this.settled.set(attempt.id, value);
    if (this.settled.size > settledLimit)
      this.settled.delete(this.settled.keys().next().value!);
    return value ?? undefined;
  }
}
