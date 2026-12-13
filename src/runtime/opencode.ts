import { writeFile } from "node:fs/promises";
import path from "node:path";
import { openCodeToolIdentity } from "../contracts/harnesses.js";
import { openCodeProvider } from "./model-providers.js";
import type { ProcessSpec, ProcessSupervisor } from "./process-supervisor.js";

interface Bridge {
  name: string;
  command: string;
  args: string[];
}

const instructionsFile = "opencode-instructions.json";

export function writeOpenCodeInstructions(cwd: string, system: string) {
  // OpenCode trims {file:...} content and expands placeholders before parsing
  // JSON. Escape only the prompt's opening braces so the parser restores them.
  const literal = JSON.stringify(system).replaceAll("{", "\\u007b");
  return writeFile(
    path.join(cwd, instructionsFile),
    `{"agents":{"evaluation":{"system":${literal}}}}`,
    { mode: 0o600 },
  );
}

/** A recognized tool without a usable ID counts on every occurrence. */
export function openCodeTool(raw: Record<string, unknown>) {
  const part = object(raw.part);
  if (
    raw.type !== "tool_use" ||
    part?.type !== "tool" ||
    typeof part.tool !== "string"
  )
    return;
  return { name: part.tool, key: openCodeToolIdentity(part) };
}

export function openCodeToolKey(raw: Record<string, unknown>) {
  return openCodeTool(raw)?.key;
}

export function openCodeToolOutputTruncated(raw: Record<string, unknown>) {
  const part = object(raw.part);
  const state = object(part?.state);
  const metadata = object(object(state?.metadata)?.metadata);
  return (
    raw.type === "tool_use" &&
    part?.type === "tool" &&
    state?.status === "completed" &&
    metadata?.truncated === true
  );
}

function object(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export async function openCodeConversationExists(input: {
  supervisor: Pick<ProcessSupervisor, "run">;
  command: ProcessSpec;
  conversationId: string;
  signal: AbortSignal;
  timeoutMs: number;
}): Promise<boolean> {
  const configuration = JSON.parse(input.command.env!.OPENCODE_CONFIG_CONTENT!);
  // V2 run --session creates a missing session with the requested ID. Inspect
  // local metadata first, without starting MCP servers or fetching models.
  const result = await input.supervisor.run({
    executable: input.command.executable,
    args: [
      "--standalone",
      "api",
      "session.get",
      "--param",
      `sessionID=${input.conversationId}`,
    ],
    cwd: input.command.cwd,
    env: {
      ...input.command.env,
      OPENCODE_DISABLE_MODELS_FETCH: "true",
      OPENCODE_CONFIG_CONTENT: JSON.stringify({
        ...configuration,
        mcp: { servers: {} },
      }),
    },
    signal: input.signal,
    timeoutMs: Math.min(input.timeoutMs, 15_000),
    maxOutputBytes: 128_000,
    processLimit: 5,
  });
  if (result.interrupted) input.signal.throwIfAborted();
  if (
    result.exitCode !== 0 ||
    result.interrupted ||
    result.timedOut ||
    result.outputLimited ||
    result.invalidOutput
  )
    return false;
  try {
    const response = object(JSON.parse(result.stdout));
    return object(response?.data)?.id === input.conversationId;
  } catch {
    return false;
  }
}

export function openCodeCommand(input: {
  cwd: string;
  prompt: string;
  model: string;
  maxTurns: number;
  temperature?: number;
  maxOutputTokens?: number;
  env: Record<string, string>;
  bridges: Bridge[];
  conversationId?: string;
  timeoutMs: number;
  maxOutputBytes?: number;
}): ProcessSpec {
  const { model } = input;
  const servers = Object.fromEntries(
    input.bridges.map((bridge) => [
      bridge.name,
      {
        type: "local",
        command: [bridge.command, ...bridge.args],
        // Preserve provider JSON schemas instead of a Code Mode translation.
        codemode: false,
        timeout: {
          startup: 120_000,
          catalog: 120_000,
          execution: input.timeoutMs,
        },
      },
    ]),
  );
  const permissions = [
    { action: "*", resource: "*", effect: "deny" },
    // OpenCode renames actions (read.data becomes read_data). The bridge
    // filters both discovery and dispatch using the original MCP names.
    ...input.bridges.map((bridge) => ({
      action: `${bridge.name}_*`,
      resource: "*",
      effect: "allow",
    })),
    ...input.bridges.flatMap((bridge) => [
      {
        action: "opencode_list_mcp_resources",
        resource: bridge.name,
        effect: "allow",
      },
      {
        action: "opencode_read_mcp_resource",
        resource: `${bridge.name}:*`,
        effect: "allow",
      },
    ]),
  ];
  const provider = input.model.split("/")[0]!;
  const requestBody: Record<string, unknown> = {};
  if (input.temperature !== undefined || input.maxOutputTokens !== undefined) {
    if (provider === "amazon-bedrock") {
      requestBody.inferenceConfig = {
        ...(input.temperature !== undefined
          ? { temperature: input.temperature }
          : {}),
        ...(input.maxOutputTokens !== undefined
          ? { maxTokens: input.maxOutputTokens }
          : {}),
      };
    } else {
      if (input.temperature !== undefined)
        requestBody.temperature = input.temperature;
      if (input.maxOutputTokens !== undefined)
        requestBody[
          provider === "openai" ? "max_output_tokens" : "max_tokens"
        ] = input.maxOutputTokens;
    }
  }
  const env = input.env;
  env.XDG_CONFIG_HOME = path.join(input.cwd, "config");
  env.OPENCODE_CONFIG_DIR = path.join(input.cwd, "config", "opencode");
  env.OPENCODE_CONFIG = path.join(input.cwd, instructionsFile);
  env.OPENCODE_DISABLE_PROJECT_CONFIG = "true";
  env.OPENCODE_CONFIG_PROJECT_DISABLE = "true";
  env.OPENCODE_DISABLE_CLAUDE_CODE = "true";
  const providers = openCodeProvider(input.model, env) as Record<
    string,
    Record<string, unknown>
  >;
  if (Object.keys(requestBody).length)
    providers[provider] = { ...providers[provider], body: requestBody };
  env.OPENCODE_CONFIG_CONTENT = JSON.stringify({
    $schema: "https://opencode.ai/config.json",
    share: "disabled",
    snapshots: false,
    update: "disable",
    instructions: [],
    skills: [],
    tool_output: {
      max_bytes: input.maxOutputBytes ?? 4_000_000,
      max_lines: input.maxOutputBytes ?? 4_000_000,
    },
    experimental: { subagent_depth: 0 },
    mcp: { servers },
    providers,
    agents: {
      evaluation: {
        description: "Evaluation agent",
        mode: "primary",
        model,
        // OpenCode disables tools on the final step.
        steps: input.maxTurns + (input.bridges.length ? 1 : 0),
        permissions,
      },
    },
  });
  return {
    executable: "opencode",
    args: [
      "--standalone",
      "run",
      "--format",
      "json",
      "--agent",
      "evaluation",
      "--model",
      model,
      "--title",
      "Agent evaluation",
      ...(input.conversationId ? ["--session", input.conversationId] : []),
    ],
    cwd: input.cwd,
    env,
    input: input.prompt,
  };
}
