import type { UsageTotals } from "./assessment-passes.js";

/**
 * Prompt token classes exactly as a provider reports them for one model call.
 * An absent field means the provider did not report that class.
 */
export interface PromptTokenClasses {
  newInputTokens?: number;
  cacheWriteTokens?: number;
  cacheReadTokens?: number;
}

/** Token classes for one invocation. An absent field is not reported. */
export interface TokenClasses extends PromptTokenClasses {
  outputTokens?: number;
}

/** Who supplied a tool: a configured connection, or the harness and client. */
export type ToolSource = "connection" | "harness";

export interface ProviderToolCall {
  /** Tool name without the provider's server prefix. */
  name: string;
  /** MCP server name when the provider identifies one. */
  server?: string;
  source: ToolSource;
  /** Bounded error text when the tool reported an error. */
  error?: string;
}

/** Provider-neutral activity recovered from one sealed provider transcript. */
export interface ProviderActivity {
  tokens: TokenClasses;
  /** Prompt classes per model call, in order; absent when the provider does not report calls. */
  modelCalls?: Array<PromptTokenClasses & { inputTokens?: number }>;
  /** Tool calls in request order; absent when the transcript does not identify tool sources. */
  tools?: ProviderToolCall[];
}

export interface MetricCoverage {
  reported: number;
  missing: number;
  pending: number;
}

/** A summed metric. The value is null when attempts exist but none report it. */
export interface CoveredCount {
  value: number | null;
  coverage: MetricCoverage;
}

export interface Distribution {
  mean: number | null;
  median: number | null;
  p90: number | null;
  maximum: number | null;
  measured: number;
}

export type ToolErrorKind = "validation" | "authentication" | "query" | "other";

export type ToolErrorCounts = Record<ToolErrorKind, number>;

export interface ToolMetrics {
  name: string;
  server?: string;
  source: ToolSource;
  calls: number;
  errors: ToolErrorCounts;
}

export interface RunMetrics {
  outcome: {
    passId: string;
    name: string;
    correct: number;
    judged: number;
    eligible: number;
  } | null;
  tokens: {
    /** All prompt tokens sent on every model call: new input, cache writes, and cache reads. */
    input: CoveredCount;
    newInput: CoveredCount;
    cacheWrite: CoveredCount;
    cacheRead: CoveredCount;
    output: CoveredCount;
    total: CoveredCount;
    modelCalls: CoveredCount;
    inputPerQuestion: Distribution;
    firstCallContext: { median: number | null; measured: number };
    peakCallContext: number | null;
    warmStarts: { sessions: number; measured: number };
  };
  tools: {
    byTool: ToolMetrics[];
    connectionCalls: number;
    harnessCalls: number;
    errors: ToolErrorCounts;
    coverage: MetricCoverage & { excludesStandaloneCode?: true };
  };
  time: {
    durationMs: number | null;
    answerAfterStartupMs: Distribution;
    fullAttemptMs: Distribution;
    startupMs: Distribution;
  };
  reliability: {
    attempts: number;
    retries: number;
    answered: number;
    failures: number;
    interrupted: number;
  };
  researcher: UsageTotals & { turns: number | null };
  judges: UsageTotals & { calls: number };
}

// A linked retry retains the source manifest but can select only some repetitions.
export function countRepetitions(
  results: readonly { repetition: number }[],
): number {
  return new Set(results.map((result) => result.repetition)).size;
}
