import { z } from "zod";
import {
  clearRequestKey,
  pendingRequests,
  previousJudgeRequest,
  requestDigest,
  reserveRequestKey,
  sha256,
} from "./pending-requests.js";
import {
  agentSchema,
  connectionBindingSchema,
  judgeSchema,
  researchSchema,
  targetSchema,
  type ConnectionRecord,
  type LaunchInput,
  type Question,
  type ResearchInput,
} from "../contracts.js";
import {
  createLaunch,
  createResearchLaunch,
  initialSetup,
  type SetupDraft,
} from "./drafts.js";
import {
  isCredentialField,
  hasCredentialFields,
} from "../contracts/public-settings.js";
import { httpTargetSchema } from "../contracts/http-target.js";

export function setupDraftKey(
  workspaceId: string | undefined,
): string | undefined {
  return workspaceId
    ? `aeh.setup-draft.v1:${encodeURIComponent(workspaceId)}`
    : undefined;
}
const defaults = initialSetup();
const primitiveFields: Record<string, z.ZodType> = {};
for (const [key, value] of Object.entries(defaults)) {
  if (typeof value === "string") primitiveFields[key] = z.string();
  else if (typeof value === "number")
    primitiveFields[key] = z.number().finite();
  else if (typeof value === "boolean") primitiveFields[key] = z.boolean();
}
const draftSchema = z.object({
  ...primitiveFields,
  targetKind: z.enum(["managed", "external"]),
  toolsAsJson: z.boolean().optional(),
  timeoutSeconds: z.number().finite().optional(),
  judgeEvidenceRequirement: z
    .enum(["answer", "internal-activity", "unspecified"])
    .optional(),
  questionSelection: z.enum(["all", "selected"]),
  questionIds: z.array(z.string()),
  originalConnections: z.array(connectionBindingSchema),
  reviewedSettings: z.record(connectionBindingSchema.shape.settings),
  originalJudge: judgeSchema.optional(),
  originalResearcher: agentSchema.optional(),
  externalTarget: targetSchema
    .refine((value) => value.kind === "external")
    .optional(),
  externalSavePending: z.boolean().optional(),
  jevSelection: z.object({
    connectionId: z.string(),
    model: z.string(),
    profileRevisionId: z.string().optional(),
  }),
});

async function requestHashes(
  input: LaunchInput | ResearchInput,
  source: string,
) {
  const request = [source, input];
  const [current, legacy] = await Promise.all([
    requestDigest(request),
    sha256(JSON.stringify(request)),
  ]);
  return { current, legacy };
}

/** Include the source copy so deliberate copies start separate launches. */
export async function launchDigest(
  input: LaunchInput | ResearchInput,
  source: string,
  draft?: SetupDraft,
) {
  const hashes = await requestHashes(input, source);
  const aliases = [hashes.legacy];
  // Reconstruct older requests only to recognize a lost response. Never send
  // unreviewed settings or disabled guidance, even if the old key conflicts.
  const previous: Array<ResearchInput | LaunchInput> = [];
  if (draft && Object.keys(draft.reviewedSettings).length) {
    const unbound = { ...draft, reviewedSettings: {} };
    const baseline = createLaunch(unbound);
    // Rebuilding connections must preserve the judge prompt of this retry candidate.
    const judge = ("baseline" in input ? input.baseline : input).judge;
    if (baseline.judge.agent && judge.agent)
      baseline.judge.agent.systemPrompt = judge.agent.systemPrompt;
    previous.push(
      "baseline" in input ? createResearchLaunch(unbound, baseline) : baseline,
    );
  }
  if (
    draft?.stopGuidance &&
    "baseline" in input &&
    !input.allowResearcherStop
  ) {
    for (const request of [input, ...previous]) {
      const old = researchSchema.safeParse({
        ...request,
        stopGuidance: draft.stopGuidance,
      });
      if (old.success) previous.push(old.data);
    }
  }
  for (const request of previous) {
    const old = await requestHashes(request, source);
    aliases.push(old.current, old.legacy);
  }
  return { ...hashes, aliases };
}

type LaunchHashes = Awaited<ReturnType<typeof launchDigest>>;

export async function prepareSetupLaunch(
  draft: SetupDraft,
  source: string,
  connections: ConnectionRecord[],
  questions: Array<{ id: string }>,
  storageKey: string | undefined,
) {
  const pending = storageKey ? pendingRequests(`retry:${storageKey}`) : [];
  const matches = (hashes: LaunchHashes) =>
    pending.some(
      ({ digest }) =>
        digest === hashes.current || hashes.aliases.includes(digest),
    );
  const prepare = async (value: SetupDraft) => {
    const prepareBaseline = async (baseline: LaunchInput) => {
      const input =
        value.research && value.targetKind === "managed"
          ? createResearchLaunch(value, baseline)
          : baseline;
      return { input, digest: await launchDigest(input, source, value) };
    };
    const baseline = createLaunch(value, connections);
    const current = await prepareBaseline(baseline);
    if (!pending.length || matches(current.digest)) return current;
    const previous = previousJudgeRequest(baseline, value.originalJudge);
    if (previous) {
      const prior = await prepareBaseline(previous);
      if (matches(prior.digest)) return prior;
    }
    return current;
  };
  const ids = selectedQuestionIds(draft, questions);
  if (
    ids.length !== questions.length ||
    !questions.every((question, index) => question.id === ids[index])
  )
    return prepare(draft);

  // Older clients sent explicit IDs for full selections from a saved Run.
  // Reuse those bytes when a reply is missing, or the engine rejects the key.
  if (pending.length) {
    const explicit = await prepare({
      ...draft,
      questionSelection: "selected",
      questionIds: ids,
    });
    if (matches(explicit.digest)) return explicit;
  }
  return prepare({ ...draft, questionSelection: "all", questionIds: [] });
}

// Retain the retry key even when the draft contains unsavable settings.
export function reserveLaunchKey(
  storageKey: string | undefined,
  hashes: LaunchHashes,
) {
  if (!storageKey)
    throw new Error("Wait for the workspace to load before starting.");
  return reserveRequestKey(
    `retry:${storageKey}`,
    hashes.current,
    hashes.aliases,
  );
}

export function clearSetupDraft(storageKey: string, acknowledgedKey?: string) {
  sessionStorage.removeItem(storageKey);
  if (acknowledgedKey) clearRequestKey(`retry:${storageKey}`, acknowledgedKey);
  else sessionStorage.removeItem(`retry:${storageKey}`);
}

const snapshotSchema = z.object({
  version: z.literal(1),
  section: z.enum(["agent", "questions", "tools", "evaluation", "research"]),
  source: z.string(),
  draft: draftSchema,
});
function containsCredentialSetting(text: string): boolean {
  // Drafts retain the original text, including incomplete values and keys
  // shadowed by a later duplicate. Read every key and skip quoted values.
  const scopes: boolean[] = [];
  let environment = false;
  for (const [token, quoted, colon] of text.matchAll(
    /("(?:[^"\\]|\\.)*")(\s*:)?|[{}[\]]/gu,
  )) {
    const insideEnvironment = scopes.at(-1) ?? false;
    if (token === "{" || token === "[") {
      scopes.push(environment || insideEnvironment);
    } else if (token === "}" || token === "]") {
      scopes.pop();
    } else if (quoted && colon) {
      let name: string;
      try {
        name = JSON.parse(quoted) as string;
      } catch {
        return true;
      }
      if (isCredentialField(name, insideEnvironment)) return true;
      environment = name === "environment";
      continue;
    }
    environment = false;
  }
  return false;
}
function rejectCredentialSettings(draft: SetupDraft): void {
  if (draft.externalTarget?.adapterId === "http")
    httpTargetSchema.parse(draft.externalTarget.configuration);
  const settings = [
    draft.settings,
    draft.judgeSettings,
    draft.researcherSettings,
    draft.researchSettings,
  ];
  if (
    settings.some(containsCredentialSetting) ||
    hasCredentialFields([
      draft.originalConnections,
      draft.reviewedSettings,
      draft.originalJudge,
      draft.originalResearcher,
    ])
  )
    throw new Error(
      "Keep credentials in Settings connections. This draft cannot be saved while advanced settings contain credential fields.",
    );
}

/** Form storage contains public configuration and credential references, never credential inputs. */
export function encodeSetupDraft(
  draft: SetupDraft,
  section: string,
  source: string,
): string {
  rejectCredentialSettings(draft);
  return JSON.stringify(
    snapshotSchema.parse({ version: 1, section, source, draft }),
  );
}
type StoredDraft = Partial<SetupDraft> & { objective?: string };

function restoredInstructions(saved: StoredDraft) {
  const { objective, researchInstructions, researcherPrompt, guidance } = saved;
  // Legacy copies synthesized the editor from three separate fields. Keep any edits.
  if (objective && saved.originalResearcher) {
    const fields = [
      objective,
      researcherPrompt === defaults.researcherPrompt ? "" : researcherPrompt,
      guidance,
    ];
    const generated = [...new Set(fields.filter(Boolean))].join("\n\n");
    if (researchInstructions === generated) return objective;
  }
  return researchInstructions ?? objective ?? defaults.researchInstructions;
}

export function decodeSetupDraft(value: string | null) {
  if (!value) return undefined;
  try {
    const raw = JSON.parse(value) as { draft?: unknown };
    const saved =
      raw.draft && typeof raw.draft === "object"
        ? (raw.draft as StoredDraft)
        : {};
    const parsed = snapshotSchema.parse({
      ...raw,
      draft: {
        ...initialSetup(),
        ...saved,
        // JSON omits undefined fields. A reused judge may intentionally have no declaration.
        judgeEvidenceRequirement:
          saved.judgeEvidenceRequirement ??
          (saved.originalJudge
            ? saved.originalJudge.evidenceRequirement
            : defaults.judgeEvidenceRequirement),
        researchInstructions: restoredInstructions(saved),
      },
    });
    const draft = { ...initialSetup(), ...parsed.draft } as SetupDraft;
    rejectCredentialSettings(draft);
    return { ...parsed, draft };
  } catch {
    return undefined;
  }
}
export function restoreResearchSetup(
  draft: SetupDraft,
  configuration: ResearchInput,
): SetupDraft {
  const provider = configuration.researcher.connections.find(
    (item) => item.provider !== "tableau",
  );
  return {
    ...draft,
    research: true,
    researchInstructions: configuration.objective,
    allowResearcherStop: configuration.allowResearcherStop ?? true,
    stopGuidance: configuration.stopGuidance ?? "",
    selectionMetric: configuration.selectionMetric ?? "deterministic",
    originalResearcher: configuration.researcher,
    researcherHarness: configuration.researcher.harness,
    researcherModel: configuration.researcher.model,
    researcherPrompt: configuration.researcher.systemPrompt,
    researcherSettings: JSON.stringify(
      configuration.researcher.settings,
      null,
      2,
    ),
    researcherProviderConnectionId: provider?.connectionId ?? "",
    researcherProviderConnectionProvider: provider?.provider ?? "",
    guidance: configuration.guidance,
    maxCandidates: configuration.maxCandidates,
    maxMinutes: configuration.maxDurationMs / 60_000,
    maxTargetInvocations: configuration.maxTargetInvocations,
    maxResearcherTurns: configuration.maxResearcherTurns,
    maxTotalTokens: configuration.maxTotalTokens?.toString() ?? "",
    maxCostUsd: configuration.maxCostUsd?.toString() ?? "",
    researchSettings: JSON.stringify(
      {
        allowedChanges: configuration.allowedChanges,
        searchSpace: configuration.searchSpace,
        objectiveMode: configuration.objectiveMode,
        objectiveMetrics: configuration.objectiveMetrics,
      },
      null,
      2,
    ),
  };
}
export function questionType(question: Question): string {
  if (question.answerFormat)
    return question.answerFormat.type === "scalar"
      ? question.answerFormat.valueType
      : question.answerFormat.type;
  if (question.expected === null) return "null";
  if (Array.isArray(question.expected)) return "list";
  if (
    typeof question.expected === "object" &&
    typeof question.expected.type === "string"
  )
    return question.expected.type;
  return typeof question.expected;
}
export function filterQuestions(
  questions: Question[],
  query: string,
  type: string,
  tag?: string,
): Question[] {
  const search = query.trim().toLocaleLowerCase();
  return questions.filter(
    (question) =>
      (!type || questionType(question) === type) &&
      (tag === undefined || question.tags.includes(tag)) &&
      `${question.id} ${question.text} ${question.tags.join(" ")}`
        .toLocaleLowerCase()
        .includes(search),
  );
}
export function selectedQuestionIds(
  draft: Pick<SetupDraft, "questionIds" | "questionSelection">,
  questions: Array<{ id: string }>,
): string[] {
  return draft.questionIds.length || draft.questionSelection === "selected"
    ? draft.questionIds
    : questions.map((question) => question.id);
}
