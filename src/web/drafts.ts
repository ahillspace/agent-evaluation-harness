import { hasDuplicateJsonMembers } from "../contracts/json-members.js";
import {
  questionSchema,
  launchSchema,
  canonicalLaunchSchema,
  researchSchema,
  type ResearchInput,
  type ConnectionBinding,
  type AgentConfig,
  type Blueprint,
  type Json,
  type JudgeConfig,
  type JevJudgeSelection,
  type LaunchInput,
  type Question,
  type RunRecord,
  type ExternalTargetConfig,
  type ConnectionRecord,
} from "../contracts.js";
import { savedTarget } from "../contracts/targets.js";
import { sameQuestionTask } from "../contracts/question-task.js";
import {
  ExactJsonError,
  parseExactJson,
  preservesNumber,
} from "../contracts/json-numbers.js";
import { decimalStringPattern } from "../contracts/numeric.js";
import { hasCredentialFields } from "../contracts/public-settings.js";

export interface SetupDraft {
  targetKind: "managed" | "external";
  externalTarget?: ExternalTargetConfig;
  externalRecordId?: string;
  externalSavePending?: boolean;
  judgeEvidenceRequirement:
    "answer" | "internal-activity" | "unspecified" | undefined;
  name: string;
  bankId: string;
  bankRevisionId: string;
  evaluatorRevisionId: string;
  questionIds: string[];
  questionSelection: "all" | "selected";
  harness: AgentConfig["harness"];
  model: string;
  prompt: string;
  settings: string;
  tools: string;
  // Undefined only for an older copy awaiting a choice of format.
  toolsAsJson: boolean | undefined;
  connectionId: string;
  resourceId: string;
  providerConnectionId: string;
  providerConnectionProvider: string;
  includeOtherTableau: boolean;
  originalConnections: AgentConfig["connections"];
  reviewedSettings: Record<string, ConnectionRecord["settings"]>;
  repetitions: number;
  timeoutSeconds?: number;
  concurrency: number;
  maxOutputBytes: number;
  originalJudge?: JudgeConfig;
  judge: boolean;
  judgeHarness: AgentConfig["harness"];
  judgeModel: string;
  judgeInstructions: string;
  judgeSettings: string;
  judgeProviderConnectionId: string;
  judgeProviderConnectionProvider: string;
  jevEnabled: boolean;
  jevSelection: JevJudgeSelection;
  research: boolean;
  researchInstructions: string;
  allowResearcherStop: boolean;
  stopGuidance: string;
  selectionMetric: "deterministic" | "llm" | "jev";
  researcherHarness: AgentConfig["harness"];
  researcherModel: string;
  researcherPrompt: string;
  researcherSettings: string;
  originalResearcher?: AgentConfig;
  researchSettings: string;
  researcherProviderConnectionId: string;
  researcherProviderConnectionProvider: string;
  guidance: string;
  maxCandidates: number;
  maxMinutes: number;
  maxTargetInvocations: number;
  maxResearcherTurns: number;
  maxTotalTokens: string;
  maxCostUsd: string;
}
export function initialSetup(): SetupDraft {
  return {
    targetKind: "managed",
    judgeEvidenceRequirement: "answer",
    name: "Evaluation run",
    bankId: "",
    bankRevisionId: "",
    evaluatorRevisionId: "",
    questionIds: [],
    questionSelection: "all",
    harness: "codex",
    model: "",
    prompt:
      "Answer the analytics question using the available tools. Return the answer clearly.",
    settings: "{}",
    tools: "",
    toolsAsJson: false,
    connectionId: "",
    resourceId: "",
    providerConnectionId: "",
    providerConnectionProvider: "",
    originalConnections: [],
    reviewedSettings: {},
    includeOtherTableau: true,
    repetitions: 1,
    concurrency: 1,
    maxOutputBytes: 2_000_000,
    judge: false,
    judgeHarness: "codex",
    judgeModel: "",
    judgeInstructions:
      "Assess whether the answer correctly addresses the question and expected answer.",
    judgeSettings: "{}",
    judgeProviderConnectionId: "",
    judgeProviderConnectionProvider: "",
    jevEnabled: false,
    jevSelection: { connectionId: "", model: "jev-1.13.0" },
    research: false,
    researchInstructions:
      "Improve answer accuracy without question-specific rules. Use saved evidence to propose focused changes within the allowed mutation space.",
    allowResearcherStop: true,
    stopGuidance: "",
    selectionMetric: "deterministic",
    researcherHarness: "codex",
    researcherModel: "",
    researcherPrompt:
      "Improve the analytics agent within the allowed changes. Use evidence to justify each proposal.",
    researcherSettings: "{}",
    researchSettings: JSON.stringify(
      {
        allowedChanges: ["systemPrompt", "settings", "tools"],
        objectiveMode: "lexicographic",
        objectiveMetrics: [
          { metric: "accuracy", direction: "maximize", weight: 1 },
        ],
      },
      null,
      2,
    ),
    researcherProviderConnectionId: "",
    researcherProviderConnectionProvider: "",
    guidance: "",
    maxCandidates: 5,
    maxMinutes: 60,
    maxTargetInvocations: 1000,
    maxResearcherTurns: 20,
    maxTotalTokens: "",
    maxCostUsd: "",
  };
}
export function objectJson(source: string): Record<string, Json> {
  const value: unknown = JSON.parse(source);
  if (hasDuplicateJsonMembers(source))
    throw new Error(
      "Duplicate JSON member name. Enter each setting only once per object.",
    );
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Enter a JSON object for advanced settings.");
  return value as Record<string, Json>;
}
export function roleSettings(
  source: string,
  connectionId: string,
): Record<string, Json> {
  const settings = objectJson(source);
  if (hasCredentialFields(settings))
    throw new Error("Keep credentials in Settings connections.");
  return {
    ...settings,
    authSource: connectionId ? "connection" : "local",
  };
}
export function toggleJev(
  draft: SetupDraft,
  enabled: boolean,
  connections: ConnectionRecord[],
): SetupDraft {
  const usable = connections.filter(
    (connection) =>
      connection.provider === "typesafe" && connection.hasCredentials,
  );
  return {
    ...draft,
    jevEnabled: enabled,
    jevSelection:
      enabled && !draft.jevSelection.connectionId && usable.length === 1
        ? { ...draft.jevSelection, connectionId: usable[0]!.id }
        : draft.jevSelection,
  };
}
export function suggestedName(
  name: string,
  suffix: "copy" | "configuration",
): string {
  const limit = canonicalLaunchSchema.shape.name.removeDefault().maxLength!;
  const prefix = name
    .slice(0, limit - suffix.length - 1)
    .replace(/[\uD800-\uDBFF]$/u, "");
  return prefix.trimEnd() + " " + suffix;
}

export function judgeSystemPrompt(
  original: JudgeConfig | undefined,
  instructions: string,
): string {
  // Retain the saved request for replay. The engine resolves inherited prompts after hashing.
  return original?.agent &&
    original.agent.systemPrompt !== original.instructions
    ? original.agent.systemPrompt
    : instructions;
}

export function hasConnection(
  connections: ConnectionRecord[],
  provider: string,
  id: string,
) {
  return connections.some(
    (item) =>
      item.id === id && item.provider === provider && item.hasCredentials,
  );
}

// Keep the model binding in its original position. Tableau bridge names depend on array indices.
function withProvider(
  draft: SetupDraft,
  original: ConnectionBinding[],
  id: string,
  provider: string,
): ConnectionBinding[] {
  const bindings = [...original];
  const index = bindings.findIndex((item) => item.provider !== "tableau");
  if (!id) {
    if (index >= 0) bindings.splice(index, 1);
  } else if (
    bindings[index]?.connectionId !== id ||
    bindings[index]?.provider !== provider
  ) {
    bindings[index < 0 ? bindings.length : index] = {
      connectionId: id,
      provider,
      settings: draft.reviewedSettings[id] ?? {},
      credentialFields: [],
    };
  }
  return bindings;
}

export function judgeConnections(draft: SetupDraft): ConnectionBinding[] {
  return withProvider(
    draft,
    draft.originalJudge?.agent?.connections ?? [],
    draft.judgeProviderConnectionId,
    draft.judgeProviderConnectionProvider,
  );
}

export function researcherConnections(draft: SetupDraft): ConnectionBinding[] {
  const original = draft.originalResearcher?.connections.find(
    (binding) => binding.provider !== "tableau",
  );
  return withProvider(
    draft,
    original ? [original] : [],
    draft.researcherProviderConnectionId,
    draft.researcherProviderConnectionProvider,
  );
}

export function additionalTableau(draft: SetupDraft): ConnectionBinding[] {
  const sites = draft.originalConnections.filter(
    (binding) => binding.provider === "tableau",
  );
  return sites[0]?.connectionId === draft.connectionId ? sites.slice(1) : [];
}

export function targetConnections(draft: SetupDraft): ConnectionBinding[] {
  const bindings = withProvider(
    draft,
    draft.originalConnections,
    draft.providerConnectionId,
    draft.providerConnectionProvider,
  );
  const first = bindings.findIndex((item) => item.provider === "tableau");
  if (!draft.connectionId)
    return bindings.filter((item) => item.provider !== "tableau");
  const saved = bindings[first];
  const reuse = saved?.connectionId === draft.connectionId;
  const selected: ConnectionBinding = reuse
    ? { ...saved }
    : {
        connectionId: draft.connectionId,
        provider: "tableau",
        settings: draft.reviewedSettings[draft.connectionId] ?? {},
        credentialFields: [],
      };
  if (draft.resourceId) selected.resourceId = draft.resourceId;
  else if (selected.resourceId) delete selected.resourceId;
  if (first < 0) return [selected, ...bindings];
  bindings[first] = selected;
  if (reuse && draft.includeOtherTableau) return bindings;
  return bindings.filter(
    (item, index) => item.provider !== "tableau" || index === first,
  );
}

export const researchOptions = researchSchema
  .pick({
    allowedChanges: true,
    searchSpace: true,
    objectiveMode: true,
    objectiveMetrics: true,
  })
  .strict();

const decimalBudget = new RegExp(decimalStringPattern, "u");

function optionalBudget(
  draft: SetupDraft,
  field: "maxTotalTokens" | "maxCostUsd",
) {
  const text = draft[field].trim();
  if (!text) return undefined;
  const value = Number(text);
  if (
    !decimalBudget.test(text) ||
    !preservesNumber(text.replace(/^\+/u, ""), value) ||
    !researchSchema.shape[field].safeParse(value).success
  )
    throw new Error(
      field === "maxTotalTokens"
        ? "In Research, enter a positive whole number for Total token budget or clear the field."
        : "In Research, enter a positive amount for Cost budget (USD) or clear the field.",
    );
  return value;
}

export function createResearchLaunch(
  draft: SetupDraft,
  baseline: LaunchInput,
): ResearchInput {
  return researchSchema.parse({
    ...researchOptions.parse(objectJson(draft.researchSettings)),
    name: draft.name,
    baseline,
    researcher: {
      harness: draft.researcherHarness,
      model: draft.researcherModel,
      systemPrompt: draft.researcherPrompt,
      settings: roleSettings(
        draft.researcherSettings,
        draft.researcherProviderConnectionId,
      ),
      tools: [],
      connections: researcherConnections(draft),
    },
    objective: draft.researchInstructions,
    guidance: draft.guidance,
    allowResearcherStop: draft.allowResearcherStop,
    ...(draft.allowResearcherStop && draft.stopGuidance
      ? { stopGuidance: draft.stopGuidance }
      : {}),
    selectionMetric: draft.selectionMetric,
    maxCandidates: draft.maxCandidates,
    maxDurationMs: Math.round(draft.maxMinutes * 60_000),
    maxTargetInvocations: draft.maxTargetInvocations,
    maxResearcherTurns: draft.maxResearcherTurns,
    maxTotalTokens: optionalBudget(draft, "maxTotalTokens"),
    maxCostUsd: optionalBudget(draft, "maxCostUsd"),
  });
}

export const reviewToolNames =
  "Review the copied allowlist in Tools before starting.";

export function needsExactToolName(name: string) {
  return name.trim() !== name || /[,\r\n]/u.test(name);
}

export function toolFields(names: string[]) {
  const toolsAsJson = names.some(needsExactToolName);
  return {
    toolsAsJson,
    tools: toolsAsJson ? JSON.stringify(names, null, 2) : names.join("\n"),
  };
}

export function splitToolNames(tools: string) {
  return tools
    .split(/[\n,]/)
    .map((value) => value.trim())
    .filter(Boolean);
}

export function selectedTools({
  tools,
  toolsAsJson,
}: SetupDraft): string[] | undefined {
  if (toolsAsJson === undefined) return undefined;
  if (!tools.trim()) return [];
  if (!toolsAsJson) return splitToolNames(tools);
  try {
    const names: unknown = JSON.parse(tools);
    if (
      Array.isArray(names) &&
      names.every((name) => typeof name === "string" && name.length)
    )
      return names;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  return undefined;
}

export function createLaunch(
  draft: SetupDraft,
  available?: ConnectionRecord[],
): LaunchInput {
  if (draft.questionSelection === "selected" && !draft.questionIds.length)
    throw new Error("Select at least one question before starting a run.");
  if (
    draft.jevEnabled &&
    (!draft.jevSelection.connectionId.trim() ||
      (available &&
        !hasConnection(available, "typesafe", draft.jevSelection.connectionId)))
  )
    throw new Error(
      "Choose a Jev connection in Evaluation before starting a run.",
    );
  const connections =
    draft.targetKind === "managed" ? targetConnections(draft) : [];
  if (
    available &&
    connections.some(
      (binding) =>
        binding.provider === "tableau" &&
        !hasConnection(available, "tableau", binding.connectionId),
    )
  )
    throw new Error(
      "A saved Tableau connection is unavailable. Replace or remove it in Tools.",
    );
  const tools = draft.targetKind === "managed" ? selectedTools(draft) : [];
  if (!tools && draft.toolsAsJson === undefined)
    throw new Error(reviewToolNames);
  if (!tools)
    throw new Error("In Tools, enter a JSON array of nonempty tool names.");
  if (draft.targetKind === "managed" && tools.length && !draft.connectionId)
    throw new Error(
      "Choose a Tableau connection or clear the tool allowlist in Tools.",
    );
  return launchSchema.parse({
    name: draft.name,
    bankRevisionId: draft.bankRevisionId,
    evaluatorRevisionId: draft.evaluatorRevisionId || undefined,
    questionIds: draft.questionIds.length ? draft.questionIds : undefined,
    repetitions: draft.repetitions,
    target:
      draft.targetKind === "external"
        ? draft.externalTarget
        : {
            kind: "managed",
            agent: {
              harness: draft.harness,
              model: draft.model,
              systemPrompt: draft.prompt,
              settings: roleSettings(
                draft.settings,
                draft.providerConnectionId,
              ),
              tools,
              connections,
            },
          },
    limits: {
      timeoutMs:
        draft.timeoutSeconds === undefined
          ? undefined
          : Math.round(draft.timeoutSeconds * 1000),
      concurrency: draft.concurrency,
      maxOutputBytes: draft.maxOutputBytes,
    },
    judge: {
      evidenceRequirement: draft.judgeEvidenceRequirement,
      enabled: draft.judge,
      instructions: draft.judgeInstructions,
      ...(draft.judge
        ? {
            agent: {
              tools: [],
              ...draft.originalJudge?.agent,
              connections: judgeConnections(draft),
              settings: roleSettings(
                draft.judgeSettings,
                draft.judgeProviderConnectionId,
              ),
              harness: draft.judgeHarness,
              model: draft.judgeModel,
              systemPrompt: judgeSystemPrompt(
                draft.originalJudge,
                draft.judgeInstructions,
              ),
            },
          }
        : {}),
    },
    jevJudge: draft.jevEnabled ? draft.jevSelection : undefined,
  });
}
export function restoreSetup(source: Blueprint | RunRecord): SetupDraft {
  const value = "manifest" in source ? source.manifest : source;
  const target = savedTarget(value);
  const agent = target.kind === "managed" ? target.agent : undefined;
  const defaults = initialSetup();
  const connections = agent?.connections ?? [];
  const tableau = connections.find((item) => item.provider === "tableau");
  const provider = connections.find((item) => item.provider !== "tableau");
  const judgeProvider = value.judge.agent?.connections.find(
    (item) => item.provider !== "tableau",
  );
  return {
    ...defaults,
    targetKind: target.kind,
    externalTarget: target.kind === "external" ? target : undefined,
    judgeEvidenceRequirement: value.judge.evidenceRequirement,
    name: suggestedName(source.name, "copy"),
    ...("manifest" in source
      ? {
          bankId: source.manifest.bank.bankId,
          bankRevisionId: source.manifest.bank.id,
          evaluatorRevisionId: source.manifest.evaluator.id,
          questionIds: source.manifest.questions.map((question) => question.id),
          questionSelection: "selected" as const,
        }
      : {}),
    harness: agent?.harness ?? "codex",
    model: agent?.model ?? "",
    prompt: agent?.systemPrompt ?? defaults.prompt,
    settings: JSON.stringify(agent?.settings ?? {}, null, 2),
    ...toolFields(agent?.tools ?? []),
    connectionId: tableau?.connectionId ?? "",
    resourceId: tableau?.resourceId ?? "",
    providerConnectionId: provider?.connectionId ?? "",
    providerConnectionProvider: provider?.provider ?? "",
    originalConnections: connections,
    repetitions: value.repetitions,
    timeoutSeconds: value.limits.timeoutMs / 1000,
    concurrency: value.limits.concurrency,
    maxOutputBytes: value.limits.maxOutputBytes,
    originalJudge: value.judge,
    jevEnabled: !!value.jevJudge,
    jevSelection: value.jevJudge
      ? {
          connectionId: value.jevJudge.connection.connectionId,
          model: value.jevJudge.model,
          profileRevisionId: value.jevJudge.profile.id,
        }
      : defaults.jevSelection,
    judge: value.judge.enabled,
    judgeHarness: value.judge.agent?.harness ?? "codex",
    judgeModel: value.judge.agent?.model ?? "",
    judgeInstructions: value.judge.instructions,
    judgeSettings: JSON.stringify(value.judge.agent?.settings ?? {}, null, 2),
    judgeProviderConnectionId: judgeProvider?.connectionId ?? "",
    judgeProviderConnectionProvider: judgeProvider?.provider ?? "",
  };
}

export function parseExpectedAnswer(text: string, location?: string): Json {
  try {
    return parseExactJson(text) as Json;
  } catch (error) {
    if (error instanceof SyntaxError) return text;
    if (location && error instanceof ExactJsonError)
      throw new ExactJsonError(
        `${location}, expected answer - ${error.message}`,
      );
    throw error;
  }
}

function csvRecords(source: string) {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let state: "plain" | "quoted" | "closed" = "plain";
  const invalid = () =>
    new Error(
      `CSV row ${rows.length + 1}, column ${row.length + 1} has invalid quoting.`,
    );
  function endRow() {
    if (row.length || cell.trim() || state === "closed") row.push(cell);
    rows.push(row);
    row = [];
  }
  for (let index = 0; index < source.length; index++) {
    const char = source[index]!;
    if (state === "quoted") {
      if (char !== '"') cell += char;
      else if (source[index + 1] === '"') {
        cell += '"';
        index++;
      } else state = "closed";
    } else if (char === "," || char === "\n" || char === "\r") {
      if (char === ",") row.push(cell);
      else {
        endRow();
        if (char === "\r" && source[index + 1] === "\n") index++;
      }
      cell = "";
      state = "plain";
    } else if (state === "closed") throw invalid();
    else if (char === '"') {
      if (cell) throw invalid();
      state = "quoted";
    } else cell += char;
  }
  if (state === "quoted") throw invalid();
  endRow();
  return rows;
}

export function parseQuestions(
  source: string,
  previous: Question[] = [],
): Question[] {
  const trimmed = source.trimStart();
  if (!trimmed) throw new Error("Add at least one question.");
  const questions: Question[] = [];
  const ids = new Map<string, string>();
  function add(value: unknown, location: string) {
    const parsed = questionSchema.safeParse(value);
    if (!parsed.success) {
      const issue = parsed.error.issues[0]!;
      throw new Error(`${location} ${issue.path.join(".")} - ${issue.message}`);
    }
    const first = ids.get(parsed.data.id);
    if (first)
      throw new Error(
        `${location} has a duplicate ID "${parsed.data.id}", already used in ${first}.`,
      );
    ids.set(parsed.data.id, location);
    questions.push(parsed.data);
  }
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    let value: unknown;
    try {
      value = parseExactJson(trimmed);
    } catch (error) {
      if (!(error instanceof ExactJsonError)) throw error;
      const [index, ...fields] =
        error.path[0] === "questions" ? error.path.slice(1) : error.path;
      if (typeof index !== "number") throw error;
      const location = `JSON question ${index + 1}`;
      if (fields[0] === "expected") fields[0] = "expected answer";
      throw new ExactJsonError(
        `${location}${fields.length ? ", " + fields.join(".") : ""} - ${error.message}`,
      );
    }
    const records = Array.isArray(value)
      ? value
      : (value as { questions?: unknown }).questions;
    if (!Array.isArray(records))
      throw new Error("JSON must contain a questions array.");
    records.forEach((record, index) =>
      add(record, `JSON question ${index + 1}`),
    );
  } else {
    const rows = csvRecords(source.replace(/^\uFEFF/, ""));
    const headerIndex = rows.findIndex((row) => row.length > 0);
    const headers = rows[headerIndex]!.map((header) => {
      const name = header.trim().toLowerCase();
      return name === "text" ? "question" : name;
    });
    if (headers.includes("") || new Set(headers).size !== headers.length)
      throw new Error(
        "CSV header names must be unique and nonempty. Use either question or text.",
      );
    const textIndex = headers.indexOf("question");
    const expectedIndex = headers.indexOf("expected");
    if (textIndex < 0 || expectedIndex < 0)
      throw new Error(
        "CSV requires question (or text) and expected columns. Optional columns are id and tags.",
      );
    const idIndex = headers.indexOf("id");
    const tagsIndex = headers.indexOf("tags");
    const published = new Map(
      previous.map((question) => [question.id, question]),
    );
    rows.forEach((cells, index) => {
      if (!cells.length || index === headerIndex) return;
      const location = `CSV row ${index + 1}`;
      if (cells.length !== headers.length)
        throw new Error(
          `${location} has ${cells.length} fields. The header requires ${headers.length}.`,
        );
      const id = cells[idIndex] || `q${questions.length + 1}`;
      const old = published.get(id);
      if (
        !cells[idIndex] &&
        old &&
        !sameQuestionTask(old, { text: cells[textIndex]! })
      )
        throw new Error(
          `${location} would assign ${id} to a different question. Supply an explicit id column to preserve question identities.`,
        );
      add(
        {
          id,
          text: cells[textIndex],
          expected: parseExpectedAnswer(cells[expectedIndex]!, location),
          tags: (cells[tagsIndex] ?? "").split("|").filter(Boolean),
        },
        location,
      );
    });
  }
  if (!questions.length) throw new Error("Add at least one question.");
  return questions;
}
