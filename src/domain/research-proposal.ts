import { isDeepStrictEqual } from "node:util";
import {
  agentSchema,
  type AgentConfig,
  type Json,
  type ResearchInput,
} from "../contracts.js";
import { AppError } from "./errors.js";
import { canonical, digest } from "./identity.js";
import { referenceAnswerValue } from "../contracts/answer-format.js";
import {
  defaultBedrockMaxOutputTokens,
  defaultMaxTurns,
  effectiveModel,
  usesCodeMode,
  validateModelSettings,
} from "../contracts/model-settings.js";
import { namedTableauTools } from "../contracts/tableau-settings.js";

const distinctiveLength = 8;

/** Keep the largest valid examples, even inside a non-JSON note or link label. */
function* structuredExamples(text: string): Generator<object> {
  const examples: { start: number; end: number }[] = [];
  const stack: { start: number; firstChild: number; parts: string[] }[] = [];
  let cursor = 0;
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (quoted) {
      if (char === "\\") i++;
      else if (char === '"') quoted = false;
    } else if (char === "{" || char === "[") {
      stack.at(-1)?.parts.push(text.slice(cursor, i));
      stack.push({ start: i, firstChild: examples.length, parts: [] });
      cursor = i;
    } else if (stack.length && char === '"') quoted = true;
    else if (stack.length && (char === "}" || char === "]")) {
      const { start, firstChild, parts } = stack.pop()!;
      parts.push(text.slice(cursor, i + 1));
      cursor = i + 1;
      // Check each level with its children replaced by a single token. An
      // invalid parent leaves its valid children in the list of examples.
      try {
        JSON.parse(parts.join(""));
        examples.length = firstChild;
        examples.push({ start, end: cursor });
        stack.at(-1)?.parts.push("null");
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        stack.at(-1)?.parts.push("!");
      }
    }
  }
  // The remaining ranges are disjoint, so their total size is bounded by the prompt.
  for (const { start, end } of examples) {
    const length = end - start;
    // Keep short standalone JSON, but do not mistake citations like [1] for examples.
    if (length < distinctiveLength && length !== text.length) continue;
    yield JSON.parse(text.slice(start, end)) as object;
  }
}

/** Give equal objects and arrays the same ID without reserializing nested children. */
function structureId(
  root: object,
  ids: Map<string, number>,
  examples?: Set<number>,
): number {
  const containers = [root];
  for (const container of containers)
    for (const child of Object.values(container))
      if (child !== null && typeof child === "object") containers.push(child);
  const resolved = new Map<object, number>();
  // A single-item array distinguishes child IDs from primitive numbers.
  const entry = (value: unknown) =>
    value !== null && typeof value === "object" ? [resolved.get(value)] : value;
  for (const container of containers.reverse()) {
    const key = canonical(
      Array.isArray(container)
        ? container.map(entry)
        : Object.fromEntries(
            Object.entries(container).map(([k, v]) => [k, entry(v)]),
          ),
    );
    const id = ids.get(key) ?? ids.size;
    ids.set(key, id);
    resolved.set(container, id);
    examples?.add(id);
  }
  return resolved.get(root)!;
}

/** Short scalars also occur in ordinary settings. Compare both typed and natural answers. */
function copiedAnswer(
  disclosedAnswers: readonly Json[],
  before: unknown,
  after: unknown,
): boolean {
  if (!disclosedAnswers.length || isDeepStrictEqual(before, after))
    return false;
  const ids = new Map<string, number>();
  const decoded = new Map<string, Set<number>>();
  function examples(text: string): Set<number> {
    const cached = decoded.get(text);
    if (cached !== undefined) return cached;
    const values = new Set<number>();
    for (const example of structuredExamples(text.trim()))
      structureId(example, ids, values);
    decoded.set(text, values);
    return values;
  }
  const copied = (value: Json) => {
    const text = typeof value === "string" ? value : JSON.stringify(value);
    const distinctiveText = text.trim().length >= distinctiveLength;
    const structured =
      value !== null &&
      typeof value === "object" &&
      Object.keys(value).length > 0;
    if (!structured && !distinctiveText) return false;
    let id: number | undefined;
    function contains(field: unknown): boolean {
      if (typeof field === "string") {
        if (distinctiveText && field.includes(text)) return true;
        if (!structured) return false;
        const found = examples(field);
        if (!found.size) return false;
        id ??= structureId(value, ids);
        return found.has(id);
      }
      if (!field || typeof field !== "object")
        return distinctiveText && field === value;
      if (structured && isDeepStrictEqual(field, value)) return true;
      return Object.values(field).some(contains);
    }
    return contains(after) && !contains(before);
  };
  return disclosedAnswers.some((expected) => {
    const answer = referenceAnswerValue(expected);
    if (copied(answer) || (answer !== expected && copied(expected)))
      return true;
    return (
      expected !== null &&
      typeof expected === "object" &&
      !Array.isArray(expected) &&
      expected.type === "string" &&
      Array.isArray(expected.aliases) &&
      expected.aliases.some(
        (alias) => typeof alias === "string" && copied(alias),
      )
    );
  });
}

function effectiveTools(tools: string[]) {
  const named = namedTableauTools(tools);
  return tools.length && !named.length ? ["*"] : [...new Set(named)].sort();
}

/** Compare provider defaults without mutating proposals or frozen manifests. */
function effectiveAgent(agent: AgentConfig): AgentConfig {
  const settings: AgentConfig["settings"] = {
    maxTurns: defaultMaxTurns,
    ...agent.settings,
  };
  // Resolution always derives this field from the immutable connections.
  delete settings.authSource;
  if (agent.harness === "bedrock")
    settings.maxOutputTokens ??= defaultBedrockMaxOutputTokens;
  if (agent.harness === "codex") settings.codeMode = usesCodeMode(settings);
  return { ...agent, settings, tools: effectiveTools(agent.tools) };
}

export function researchAgentKey(agent: AgentConfig) {
  // Once authorized, the same variant counts once whichever field selected it.
  const effective = effectiveAgent(agent);
  effective.model = effectiveModel(agent);
  if (agent.harness === "opencode") delete effective.settings.reasoningEffort;
  return digest(effective);
}

export function validateResearchProposal(
  configuration: ResearchInput,
  baseline: AgentConfig,
  proposal: AgentConfig,
  disclosedAnswers: readonly Json[] = [],
): AgentConfig {
  const parsed = agentSchema.parse(proposal);
  const original = effectiveAgent(baseline);
  const candidate = effectiveAgent(parsed);
  // A model-only change can select another variant. When either side specifies
  // effort, a matching suffix on the other side already supplies that setting.
  const effort =
    original.settings.reasoningEffort ?? candidate.settings.reasoningEffort;
  if (parsed.harness === "opencode" && typeof effort === "string") {
    for (const agent of [original, candidate])
      if (agent.model.endsWith(`#${effort}`))
        agent.settings.reasoningEffort ??= effort;
  }
  const fields = new Set<string>(configuration.allowedChanges);
  for (const field of [
    "harness",
    "model",
    "systemPrompt",
    "settings",
    "tools",
    "connections",
  ] as const) {
    if (
      !fields.has(field) &&
      digest(original[field]) !== digest(candidate[field])
    )
      throw new AppError(
        "mutation_not_allowed",
        `The researcher changed ${field}, which is outside the allowed mutation space.`,
      );
    if (copiedAnswer(disclosedAnswers, baseline[field], parsed[field]))
      throw new AppError(
        "mutation_not_allowed",
        "The researcher copied a private reference answer into the proposed configuration.",
      );
  }
  validateModelSettings(parsed.harness, parsed.settings, parsed.model);
  const space = configuration.searchSpace;
  if (
    space?.models &&
    !space.models.includes(parsed.model) &&
    !space.models.includes(effectiveModel(parsed))
  )
    throw new AppError(
      "mutation_not_allowed",
      "The proposed model is outside the allowed search space.",
    );
  const allowedTools = space?.tools && new Set(space.tools);
  if (allowedTools?.has("tableau.*")) allowedTools.add("*");
  if (allowedTools && candidate.tools.some((tool) => !allowedTools.has(tool)))
    throw new AppError(
      "mutation_not_allowed",
      "The proposed tools are outside the allowed search space.",
    );
  if (
    space?.maxSystemPromptLength &&
    parsed.systemPrompt.length > space.maxSystemPromptLength
  )
    throw new AppError(
      "mutation_not_allowed",
      "The proposed system prompt exceeds its search space limit.",
    );
  if (space?.settings) {
    for (const key of new Set([
      ...Object.keys(original.settings),
      ...Object.keys(candidate.settings),
    ])) {
      if (digest(candidate.settings[key]) === digest(original.settings[key]))
        continue;
      if (
        !space.settings[key]?.some(
          (value) => digest(value) === digest(candidate.settings[key]),
        )
      )
        throw new AppError(
          "mutation_not_allowed",
          `The proposed ${key} setting is outside the allowed search space.`,
        );
    }
  }
  return parsed;
}
