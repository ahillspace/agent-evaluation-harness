import { z } from "zod";
import { claudeEnvironmentSchema } from "./claude-environment.js";
import { supportsProvider } from "./harnesses.js";
import type { AgentConfig } from "../contracts.js";

export const defaultMaxTurns = 40;
export const defaultBedrockMaxOutputTokens = 4096;

export function usesCodeMode(settings: Record<string, unknown>) {
  return settings.codeMode !== false;
}

/** Existing frozen OpenCode records used the explicit effort in preference to a suffix. */
export function effectiveModel({
  harness,
  model,
  settings,
}: {
  harness: string;
  model: string;
  settings: Record<string, unknown>;
}) {
  const effort = settings.reasoningEffort;
  return harness === "opencode" && typeof effort === "string" && effort
    ? `${model.replace(/#[^#]+$/, "")}#${effort}`
    : model;
}

/** Judges and researchers retain model credentials, never target bridges. */
export function modelOnlyAgent(agent: AgentConfig): AgentConfig {
  return {
    ...agent,
    tools: [],
    connections: agent.connections.filter(
      (binding) => binding.provider !== "tableau",
    ),
  };
}

export const settingsSchema = z
  .object({
    authSource: z.enum(["local", "connection"]).optional(),
    codeMode: z.boolean().optional(),
    maxTurns: z.number().int().min(1).max(500).default(defaultMaxTurns),
    reasoningEffort: z
      .enum([
        "none",
        "minimal",
        "low",
        "medium",
        "high",
        "xhigh",
        "max",
        "ultra",
      ])
      .optional(),
    temperature: z.number().min(0).max(2).optional(),
    maxOutputTokens: z.number().int().min(1).max(1_000_000).optional(),
    environment: claudeEnvironmentSchema.optional(),
  })
  .strict();

export function validateModelSettings(
  harness: string,
  value: unknown,
  model?: string,
) {
  const settings = settingsSchema.parse(value);
  const openCodeProvider =
    harness === "opencode" && model ? model.split("/")[0] : undefined;
  if (
    model?.includes("#") &&
    effectiveModel({ harness, model, settings }) !== model
  )
    throw new Error(
      "The OpenCode model variant must match reasoningEffort. Remove one or select the same value.",
    );
  if (
    openCodeProvider !== undefined &&
    (settings.temperature !== undefined ||
      settings.maxOutputTokens !== undefined) &&
    !supportsProvider(harness, openCodeProvider)
  )
    throw new Error(
      `OpenCode request settings are not supported for provider: ${openCodeProvider}. Remove temperature and maxOutputTokens.`,
    );
  if (harness !== "claude" && settings.environment !== undefined)
    throw new Error(
      `${harness} does not support environment settings. They apply only to Claude Code.`,
    );
  if (harness !== "codex" && settings.codeMode !== undefined)
    throw new Error("codeMode is supported only by Codex.");
  if (
    (harness === "bedrock" || openCodeProvider === "amazon-bedrock") &&
    settings.temperature !== undefined &&
    settings.temperature > 1
  )
    throw new Error("Bedrock Converse temperature must be from 0 to 1.");
  if (harness === "bedrock" && settings.reasoningEffort !== undefined)
    throw new Error(
      "Bedrock Converse does not expose reasoningEffort in this adapter.",
    );
  if (
    (harness === "codex" || harness === "claude") &&
    (settings.temperature !== undefined ||
      settings.maxOutputTokens !== undefined)
  )
    throw new Error(
      `${harness} does not support temperature or maxOutputTokens in this adapter.`,
    );
  if (
    harness === "claude" &&
    settings.reasoningEffort &&
    !["low", "medium", "high", "xhigh", "max"].includes(
      settings.reasoningEffort,
    )
  )
    throw new Error(
      "Claude reasoningEffort must be low, medium, high, xhigh, or max.",
    );
  return settings;
}
