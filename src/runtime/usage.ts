import type { TargetOutput } from "../contracts.js";
import { CostTotal } from "../contracts/cost.js";
import { codexUsageMissing } from "../contracts/harnesses.js";
import { record } from "./harness.js";

type KnownUsage = NonNullable<TargetOutput["usage"]>;
const tokens = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/** An absent split is unavailable. An explicit contradiction invalidates older saved reads too. */
export function codexPromptTokens(data: Record<string, unknown>) {
  const input = data.input_tokens,
    read = data.cached_input_tokens,
    written = data.cache_write_input_tokens;
  if (!tokens(input) || read === undefined) return undefined;
  if (
    !tokens(read) ||
    (written !== undefined && !tokens(written)) ||
    read + (written ?? 0) > input
  )
    return null;
  return {
    newInputTokens: input - read - (written ?? 0),
    cacheReadTokens: read,
    cacheWriteTokens: written,
  };
}

function addTokens(current?: number, addition?: number) {
  return current !== undefined &&
    addition !== undefined &&
    tokens(current + addition)
    ? current + addition
    : undefined;
}

export function normalizeHarnessUsage(
  harness: string,
  data: unknown,
): KnownUsage | undefined {
  if (!record(data)) return undefined;
  let inputTokens: number | undefined;
  let outputTokens: number | undefined;
  let cachedInputTokens: number | undefined;
  if (harness === "opencode") {
    const usage = data.tokens;
    if (
      !record(usage) ||
      !record(usage.cache) ||
      !tokens(usage.input) ||
      !tokens(usage.output) ||
      !tokens(usage.reasoning) ||
      !tokens(usage.cache.read) ||
      !tokens(usage.cache.write)
    )
      return undefined;
    // Both V1 and V2 report uncached input and visible output separately from
    // cache and reasoning. Restore each disjoint component exactly once.
    // https://github.com/anomalyco/opencode/blob/v2.3.2/packages/core/src/session/usage.ts
    inputTokens = usage.input + usage.cache.read + usage.cache.write;
    outputTokens = usage.output + usage.reasoning;
    cachedInputTokens = usage.cache.read;
    if (
      usage.total !== undefined &&
      (!tokens(usage.total) || usage.total !== inputTokens + outputTokens)
    )
      return undefined;
  } else if (harness === "codex") {
    if (
      !tokens(data.input_tokens) ||
      !tokens(data.output_tokens) ||
      codexUsageMissing(data.input_tokens, data.output_tokens)
    )
      return undefined;
    // Codex reports inclusive input/output counts; cache and reasoning are subsets.
    inputTokens = data.input_tokens;
    outputTokens = data.output_tokens;
    cachedInputTokens = codexPromptTokens(data)?.cacheReadTokens;
  } else if (harness === "claude") {
    const {
      input_tokens: input,
      cache_read_input_tokens: read = 0,
      cache_creation_input_tokens: written = 0,
    } = data;
    if (
      tokens(input) &&
      tokens(read) &&
      tokens(written) &&
      tokens(input + read + written)
    )
      inputTokens = input + read + written;
    if (tokens(data.output_tokens)) outputTokens = data.output_tokens;
    if (tokens(data.cache_read_input_tokens))
      cachedInputTokens = data.cache_read_input_tokens;
  } else return undefined;
  if (
    inputTokens !== undefined &&
    outputTokens !== undefined &&
    !tokens(inputTokens + outputTokens)
  )
    return undefined;
  const report = {
    ...(inputTokens === undefined ? {} : { inputTokens }),
    ...(outputTokens === undefined ? {} : { outputTokens }),
    ...(cachedInputTokens === undefined ? {} : { cachedInputTokens }),
    ...(typeof data.cost === "number" &&
    Number.isFinite(data.cost) &&
    data.cost >= 0
      ? { costUsd: data.cost }
      : {}),
  };
  return Object.keys(report).length ? report : undefined;
}

/** Aggregate provider steps without hiding incomplete reports or counting duplicate IDs. */
export class HarnessUsage {
  private readonly seen = new Map<string, string>();
  private readonly openSteps = new Set<string>();
  private observed = false;
  private unknown = false;
  private inputTokens: number | undefined = 0;
  private outputTokens: number | undefined = 0;
  private readonly cost = new CostTotal();
  private legacySum?: number;
  private cachedInputTokens: number | undefined = 0;
  constructor(private readonly harness: string) {}

  static replay(harness: string, events: unknown[], legacyCostUsd?: number) {
    const usage = new HarnessUsage(harness);
    // Reproduce the pre-v6 addition order on the same validated, unique steps.
    // A different total means these events cannot explain the sealed charge.
    if (legacyCostUsd !== undefined) usage.legacySum = 0;
    for (const event of events) usage.add(event);
    if (usage.legacySum !== legacyCostUsd) return undefined;
    const total = usage.value();
    if (
      total &&
      harness === "codex" &&
      events.some((event) => record(event) && codexPromptTokens(event) === null)
    )
      return { ...total, cacheConflict: true as const };
    return total;
  }

  // OpenCode's start and finish parts have distinct IDs but share a message.
  // Keep reported usage events as evidence even if a later step never settles.
  startStep(part: unknown): void {
    if (record(part) && typeof part.messageID === "string")
      this.openSteps.add(part.messageID);
    else this.unknown = true;
  }

  markUnknown(): void {
    this.unknown = true;
  }

  add(data: unknown): void {
    const usage = normalizeHarnessUsage(this.harness, data);
    if (!usage) {
      this.unknown = true;
      return;
    }
    if (record(data) && typeof data.messageID === "string")
      this.openSteps.delete(data.messageID);
    if (
      this.harness === "opencode" &&
      record(data) &&
      record(data.tokens) &&
      record(data.tokens.cache) &&
      typeof data.id === "string"
    ) {
      // Compare validated disjoint counts. Equal inclusive totals can hide a
      // different cache or reasoning split, and object key order is irrelevant.
      const fingerprint = JSON.stringify([
        typeof data.messageID === "string" ? data.messageID : null,
        data.tokens.input,
        data.tokens.output,
        data.tokens.reasoning,
        data.tokens.cache.read,
        data.tokens.cache.write,
        usage.costUsd,
      ]);
      const previous = this.seen.get(data.id);
      if (previous !== undefined) {
        if (previous !== fingerprint) this.unknown = true;
        return;
      }
      this.seen.set(data.id, fingerprint);
    }
    this.observed = true;
    this.inputTokens = addTokens(this.inputTokens, usage.inputTokens);
    this.outputTokens = addTokens(this.outputTokens, usage.outputTokens);
    this.cachedInputTokens = addTokens(
      this.cachedInputTokens,
      usage.cachedInputTokens,
    );
    this.cost.add(usage.costUsd);
    if (this.legacySum !== undefined && usage.costUsd !== undefined)
      this.legacySum += usage.costUsd;
  }

  value(): TargetOutput["usage"] {
    if (
      !this.observed ||
      this.openSteps.size > 0 ||
      this.unknown ||
      (this.harness !== "claude" &&
        addTokens(this.inputTokens, this.outputTokens) === undefined)
    )
      return undefined;
    const costUsd = this.cost.value();
    const report = {
      ...(this.inputTokens === undefined
        ? {}
        : { inputTokens: this.inputTokens }),
      ...(this.outputTokens === undefined
        ? {}
        : { outputTokens: this.outputTokens }),
      ...(tokens(this.cachedInputTokens)
        ? { cachedInputTokens: this.cachedInputTokens }
        : {}),
      ...(costUsd === undefined ? {} : { costUsd }),
    };
    return Object.keys(report).length ? report : undefined;
  }
}
