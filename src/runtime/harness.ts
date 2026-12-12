import { claudeCommand, claudeEvent } from "./claude.js";
import { openCodeCommand } from "./opencode.js";
import { receiptContent } from "./mcp-receipts.js";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import path from "node:path";
import {
  effectiveModel,
  usesCodeMode,
  validateModelSettings,
} from "../contracts/model-settings.js";
export { settingsSchema } from "../contracts/model-settings.js";
import type {
  AgentConfig,
  Json,
  RuntimeEvent,
  PublicQuestion,
} from "../contracts.js";
import { answerFormatJsonSchema } from "../contracts/answer-format.js";
import type { McpBinding } from "./connections.js";
import type { ProcessSpec } from "./process-supervisor.js";

export function helperCommand(
  mode: string,
  ...args: string[]
): { command: string; args: string[] } {
  const source = fileURLToPath(
    new URL(
      import.meta.url.endsWith(".ts") ? "./mcp-host.ts" : "./mcp-host.js",
      import.meta.url,
    ),
  );
  return {
    command: process.execPath,
    args: [
      ...(source.endsWith(".ts")
        ? [
            "--import",
            pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href,
          ]
        : []),
      source,
      mode,
      ...args,
    ],
  };
}

/** MCP servers the harness itself supplies, as opposed to configured connections. */
export const ANSWER_BRIDGE = "answer";
export const EVIDENCE_BRIDGE = "evidence";
export const harnessBridges: ReadonlySet<string> = new Set([
  ANSWER_BRIDGE,
  EVIDENCE_BRIDGE,
]);

export function createHarnessBridges(
  input: {
    mcp: McpBinding[];
    role: "target" | "researcher" | "judge";
    cwd: string;
    answerFormatPath?: string;
  },
  env: Record<string, string>,
) {
  const { cwd } = input;
  const bridges = input.mcp.map((binding, index) => {
    // Linux limits each environment entry to 128 KiB on 4 KiB pages.
    // Split at code point boundaries and keep all values out of argv.
    const parts = JSON.stringify(binding).match(/.{1,30000}/gsu)!;
    const keys = parts.map((part, i) => {
      const key = `AEH_MCP_BINDING_${index}_${i}`;
      env[key] = part;
      return key;
    });
    return {
      name: binding.name,
      ...helperCommand("connection", ...keys),
      tools: binding.tools,
    };
  });
  if (input.role === "target")
    bridges.push({
      name: ANSWER_BRIDGE,
      ...helperCommand(
        "answer",
        path.join(cwd, "answer.json"),
        ...(input.answerFormatPath ? [input.answerFormatPath] : []),
      ),
      tools: ["submit_answer"],
    });
  if (input.role === "researcher")
    bridges.push({
      name: EVIDENCE_BRIDGE,
      ...helperCommand("evidence"),
      tools: ["read_evidence"],
    });
  return bridges;
}

export function buildHarnessCommand(input: {
  agent: AgentConfig;
  cwd: string;
  prompt: string;
  mcp: McpBinding[];
  role: "target" | "researcher" | "judge";
  conversationId?: string;
  env?: Record<string, string>;
  answerFormatPath?: string;
  timeoutMs: number;
  maxOutputBytes?: number;
  codexCatalogPath?: string;
}): ProcessSpec {
  const { agent, cwd } = input;
  const model = effectiveModel(agent);
  const settings = validateModelSettings(agent.harness, agent.settings, model);
  const env = { ...input.env };
  const bridges = createHarnessBridges(input, env);
  if (agent.harness === "codex") {
    const codeMode = usesCodeMode(settings);
    const disabled = [
      "apps",
      "browser_use",
      "browser_use_external",
      "browser_use_full_cdp_access",
      "computer_use",
      "goals",
      "hooks",
      "image_generation",
      "in_app_browser",
      "multi_agent",
      "plugins",
      "remote_plugin",
      "shell_tool",
      "skill_search",
      "tool_suggest",
      "unified_exec",
      "view_image",
      "sleep_tool",
    ];
    if (!input.codexCatalogPath)
      throw new Error("Codex requires a prepared model catalog.");
    const config: Record<string, unknown> = {
      model_catalog_json: input.codexCatalogPath,
      "features.code_mode.enabled": codeMode,
      "features.code_mode_only": codeMode,
      "features.multi_agent_v2.disable_native_tools": true,
      "tools.experimental_request_user_input.enabled": false,
      model_instructions_file: path.join(cwd, "instructions.txt"),
      web_search: "disabled",
      project_doc_max_bytes: 0,
      suppress_unstable_features_warning: true,
      approval_policy: "never",
      sandbox_mode: "read-only",
    };
    // Preserve full external schemas when helper tools use Code Mode.
    if (codeMode)
      config["features.code_mode.direct_only_tool_namespaces"] = input.mcp.map(
        (binding) => `mcp__${binding.name}`,
      );
    if (env.OPENAI_API_KEY) {
      config.model_provider = "aeh_openai";
      config["model_providers.aeh_openai.name"] =
        "Selected OpenAI API credentials";
      config["model_providers.aeh_openai.base_url"] =
        env.OPENAI_BASE_URL ?? "https://api.openai.com/v1";
      config["model_providers.aeh_openai.env_key"] = "OPENAI_API_KEY";
      config["model_providers.aeh_openai.wire_api"] = "responses";
      config["model_providers.aeh_openai.requires_openai_auth"] = false;
    }
    if (settings.reasoningEffort)
      config.model_reasoning_effort = settings.reasoningEffort;
    if (
      settings.temperature !== undefined ||
      settings.maxOutputTokens !== undefined
    )
      throw new Error(
        "Codex does not support temperature or maxOutputTokens in this adapter.",
      );
    for (const bridge of bridges) {
      config[`mcp_servers.${bridge.name}.command`] = bridge.command;
      config[`mcp_servers.${bridge.name}.args`] = bridge.args;
      config[`mcp_servers.${bridge.name}.required`] = true;
      // A selected tool must be usable without an unavailable search surface.
      config[`mcp_servers.${bridge.name}.omit_tools_from`] = ["deferred"];
      // Preserve complex tool schemas instead of Codex's default 5 KB compaction.
      config[`mcp_servers.${bridge.name}.tool_input_schema_max_bytes`] =
        1_048_576;
      config[`mcp_servers.${bridge.name}.startup_timeout_sec`] = 120;
      // The runtime's invocation deadline owns cancellation, including MCP calls.
      config[`mcp_servers.${bridge.name}.tool_timeout_sec`] =
        input.timeoutMs / 1000;
      config[`mcp_servers.${bridge.name}.env_vars`] = Object.keys(env).filter(
        (name) => name.startsWith("AEH_"),
      );
      if (bridge.tools.length) {
        config[`mcp_servers.${bridge.name}.enabled_tools`] = bridge.tools;
        // Quote tool IDs in a TOML table so dots stay literal.
        config[`mcp_servers.${bridge.name}.tools`] = Object.fromEntries(
          bridge.tools.map((tool) => [tool, { approval_mode: "approve" }]),
        );
      }
    }
    const args = [
      "--strict-config",
      "exec",
      ...(input.conversationId ? ["resume", input.conversationId] : []),
      "--json",
      "--ignore-user-config",
      "--ignore-rules",
      "--skip-git-repo-check",
      "--model",
      agent.model,
      ...(input.role === "researcher" ? [] : ["--ephemeral"]),
      ...(input.conversationId ? [] : ["--sandbox", "read-only", "--cd", cwd]),
      "--enable",
      "skip_host_skill_discovery",
      codeMode ? "--enable" : "--disable",
      "code_mode_host",
      ...disabled.flatMap((feature) => ["--disable", feature]),
      ...Object.entries(config).flatMap(([key, value]) => [
        "-c",
        `${key}=${toml(value)}`,
      ]),
      "-",
    ];
    return { executable: "codex", args, cwd, env, input: input.prompt };
  }
  if (agent.harness === "claude")
    return claudeCommand({
      cwd,
      prompt: input.prompt,
      model: agent.model,
      maxTurns: settings.maxTurns,
      reasoningEffort: settings.reasoningEffort,
      env,
      environment: settings.environment,
      bridges,
      conversationId: input.conversationId,
      persistent: input.role === "researcher",
    });
  if (agent.harness !== "opencode")
    throw new Error(`Unsupported harness: ${agent.harness}.`);
  return openCodeCommand({
    cwd,
    prompt: input.prompt,
    model,
    maxTurns: settings.maxTurns,
    temperature: settings.temperature,
    maxOutputTokens: settings.maxOutputTokens,
    env,
    bridges,
    conversationId: input.conversationId,
    timeoutMs: input.timeoutMs,
    maxOutputBytes: input.maxOutputBytes,
  });
}

export function buildTargetPrompt(
  agent: AgentConfig,
  question: PublicQuestion,
): string {
  return [
    question.text,
    question.context ?? "",
    ...agent.connections.flatMap((binding) =>
      binding.resourceId
        ? [`Connection ${binding.provider} resource: ${binding.resourceId}`]
        : [],
    ),
    "Submit your final answer with the submit_answer tool. The answer must be a JSON value.",
    ...(question.answerFormat
      ? [
          `Required public answer format: ${question.answerFormat.type === "table" ? "submit an array of row objects using exactly these column names and value types. Do not include a type/columns/rows wrapper." : question.answerFormat.type === "scalar" ? "submit one scalar value of the declared type. Do not wrap it in an array or object." : "submit a JSON list of values of the declared item type."} If submission reports a format error, correct it and call submit_answer again. JSON Schema: ${JSON.stringify(answerFormatJsonSchema(question.answerFormat))}`,
        ]
      : []),
    question.evaluationGuidance ?? "",
    ...(agent.harness === "codex"
      ? [
          !usesCodeMode(agent.settings)
            ? "Call mcp__answer.submit_answer directly with your answer as its answer argument. A text-only final message does not record an answer."
            : "Use functions.exec to call await tools.mcp__answer__submit_answer({answer: YOUR_JSON_VALUE}). A text-only final message does not record an answer.",
        ]
      : []),
  ]
    .filter(Boolean)
    .join("\n\n");
}

function toml(value: unknown): string {
  if (value && typeof value === "object" && !Array.isArray(value))
    return `{${Object.entries(value)
      .map(([key, item]) => `${JSON.stringify(key)}=${toml(item)}`)
      .join(",")}}`;
  return JSON.stringify(value);
}
export function record(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
export function redact(text: string, secrets: string[]): string {
  for (const secret of secrets
    .filter(Boolean)
    .sort((a, b) => b.length - a.length)) {
    text = text
      .split(JSON.stringify(secret).slice(1, -1))
      .join("[REDACTED]")
      .split(secret)
      .join("[REDACTED]");
  }
  return text;
}
/** Only a completely captured fresh native turn with no admitted work proves safe nonadmission. */
export function codexCapacityNotAdmitted(input: {
  harness: string;
  role: string;
  conversationId?: string;
  transcript: Json[];
  complete: boolean;
}): boolean {
  if (
    input.harness !== "codex" ||
    input.role !== "target" ||
    input.conversationId ||
    !input.complete ||
    !input.transcript.length
  )
    return false;
  const last = input.transcript.at(-1);
  if (!record(last) || last.type !== "turn.failed") return false;
  return input.transcript.every((raw) => {
    if (!record(raw)) return false;
    if (raw.type === "thread.started" || raw.type === "turn.started")
      return true;
    if (raw.type !== "error" && raw.type !== "turn.failed") return false;
    const event = normalizeEvent("codex", raw);
    return record(event?.data) && event.data.providerCode === "model_capacity";
  });
}

export function assistantMessageId(
  harness: string,
  raw: Record<string, unknown>,
): string | undefined {
  if (harness === "claude" && raw.type === "assistant" && record(raw.message))
    return typeof raw.message.id === "string" ? raw.message.id : undefined;
  if (
    harness === "opencode" &&
    (raw.type === "step_start" || raw.type === "text") &&
    record(raw.part) &&
    typeof raw.part.messageID === "string"
  )
    return raw.part.messageID;
  return undefined;
}

// The answer bridge returns this receipt without dispatching a new operation.
export function isAnswerReceipt(data: unknown): boolean {
  if (!record(data)) return false;
  if (data.server === ANSWER_BRIDGE && data.tool === "submit_answer")
    return record(data.result) && receiptContent(data.result.content);
  if (data.tool === "answer_submit_answer" && record(data.state))
    return data.state.status === "error" && receiptContent(data.state.error);
  const content = record(data.message) && data.message.content;
  return (
    Array.isArray(content) &&
    content.length === 1 &&
    record(content[0]) &&
    content[0].type === "tool_result" &&
    content[0].is_error === true &&
    receiptContent(content[0].content)
  );
}

// MCP helpers reserve their own calls before dispatch. Charge client-native
// tools to the same allowance at the first event the provider exposes.
export function reserveNativeTools(
  harness: string,
  event: RuntimeEvent | undefined,
  reserve: () => boolean,
): boolean {
  if (!event || !record(event.data)) return true;
  const data = event.data;
  if (harness === "opencode") {
    if (
      event.type === "tool.completed" &&
      (data.tool === "opencode_list_mcp_resources" ||
        data.tool === "opencode_read_mcp_resource")
    )
      return reserve();
    return true;
  }
  if (event.type !== "tool.started") return true;
  if (harness === "codex" && data.server === "codex") return reserve();
  if (harness === "claude" && record(data.message)) {
    const content = data.message.content;
    if (Array.isArray(content))
      for (const block of content)
        if (
          record(block) &&
          block.type === "tool_use" &&
          typeof block.name === "string" &&
          !block.name.startsWith("mcp__") &&
          !reserve()
        )
          return false;
  }
  return true;
}

export function normalizeEvent(
  harness: string,
  raw: Record<string, unknown>,
): RuntimeEvent | undefined {
  if (harness === "claude") return claudeEvent(raw);
  const item = record(raw.item)
    ? raw.item
    : record(raw.part)
      ? raw.part
      : undefined;
  if (raw.type === "thread.started")
    return {
      type: "conversation.started",
      message: "Provider conversation started.",
      data: { conversationId: String(raw.thread_id) },
    };
  if (item && (item.type === "mcp_tool_call" || raw.type === "tool_use")) {
    const tool = String(item.tool ?? item.name ?? "tool");
    return {
      type: raw.type === "item.started" ? "tool.started" : "tool.completed",
      message: `${tool}`,
      data: item as Json,
    };
  }
  if (
    item &&
    (item.type === "agent_message" || raw.type === "text") &&
    typeof item.text === "string"
  )
    return { type: "message", message: item.text, data: item as Json };
  if (raw.type === "turn.completed" || raw.type === "step_finish")
    return {
      type: "usage",
      message: "Provider turn completed.",
      data: (raw.usage ?? item ?? {}) as Json,
    };
  if (
    raw.type === "error" ||
    raw.type === "turn.failed" ||
    item?.type === "error"
  ) {
    const error = record(raw.error) ? raw.error : (item ?? raw);
    const details = record(error.data) ? error.data : error;
    const message =
      typeof details.message === "string"
        ? details.message
        : typeof raw.message === "string"
          ? raw.message
          : "The provider reported an error.";
    const trustedCodexError =
      harness === "codex" &&
      (raw.type === "error" || raw.type === "turn.failed");
    const nativeCode =
      details.code ??
      details.codex_error_info ??
      error.code ??
      error.codex_error_info;
    const capacity =
      trustedCodexError &&
      ((typeof nativeCode === "string" &&
        [
          "model_busy",
          "modelBusy",
          "model_capacity",
          "model_capacity_exceeded",
        ].includes(nativeCode)) ||
        message ===
          "Selected model is at capacity. Please try a different model.");
    // A single provider error can carry metadata both outside and inside data.
    const parts = details === error ? [error] : [details, error];
    const statuses = parts
      .flatMap((part) =>
        harness === "opencode"
          ? [part.statusCode, part.status]
          : [part.statusCode],
      )
      .filter(
        (status): status is number =>
          typeof status === "number" &&
          Number.isInteger(status) &&
          status >= 100 &&
          status <= 599,
      );
    const statusCode =
      statuses.find((status) => status === 401 || status === 403) ??
      statuses[0];
    const delays = parts
      .map((part) => part.retryAfterMs)
      .filter(
        (delay): delay is number =>
          typeof delay === "number" && Number.isFinite(delay) && delay >= 0,
      );
    const data = {
      ...(statusCode === undefined ? {} : { statusCode }),
      ...(capacity ? { providerCode: "model_capacity" } : {}),
      ...(delays.length ? { retryAfterMs: Math.max(...delays) } : {}),
    };
    return {
      type: "error",
      message,
      ...(Object.keys(data).length ? { data } : {}),
    };
  }
  if (harness === "opencode" && typeof raw.sessionID === "string")
    return {
      type: "provider.event",
      message: String(raw.type ?? "Provider event"),
      data: raw as Json,
    };
  return undefined;
}
// Keep conflicting members visible, including escaped names, without leaking decoded secrets.
export function redactJsonStrings(text: string, secrets: string[]) {
  return text.replace(/"(?:[^"\\]|\\.)*"/gu, (token) => {
    const decoded = JSON.parse(token) as string;
    const safe = redact(decoded, secrets);
    return safe === decoded ? token : JSON.stringify(safe);
  });
}
