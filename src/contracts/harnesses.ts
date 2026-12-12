import { z } from "zod";
import type { UsageReport } from "./assessment-passes.js";

export const modelIdSchema = z.string().min(1).max(300);

/** Codex emits zero counters for a generation with no usage report. */
export function codexUsageMissing(input?: number, output?: number) {
  return input === 0 && output === 0;
}

/** Retain independent charges when older writers saved synthetic token counts. */
export function recordedGenerationUsage(
  harness: unknown,
  usage: UsageReport["usage"],
): UsageReport["usage"] {
  if (
    harness === "codex" &&
    codexUsageMissing(usage?.inputTokens, usage?.outputTokens)
  )
    return usage?.costUsd === undefined
      ? undefined
      : { costUsd: usage.costUsd };
  return usage;
}

export function isOpenCodeModel(id: string) {
  return (
    modelIdSchema.safeParse(id).success &&
    /^[a-z0-9][a-z0-9._-]*\/[^/\s]+(?:\/[^/\s]+)*$/i.test(id)
  );
}

export const HARNESS_LABELS = {
  codex: "OpenAI Codex",
  claude: "Anthropic Claude Code",
  opencode: "OpenCode",
  bedrock: "Amazon Bedrock Converse",
} as const;
export function supportsProvider(harness: string, provider: string): boolean {
  if (harness === "codex") return provider === "openai";
  if (harness === "claude")
    return provider === "anthropic" || provider === "amazon-bedrock";
  if (harness === "bedrock") return provider === "amazon-bedrock";
  return (
    harness === "opencode" &&
    ["openai", "anthropic", "openrouter", "amazon-bedrock"].includes(provider)
  );
}
