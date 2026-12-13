import type {
  RuntimeCatalog,
  Json,
  ConnectionBinding,
  ConnectionExpectation,
  ConnectionRecord,
} from "../contracts.js";
import { canonical } from "../contracts/canonical.js";
import { useResource } from "./api.js";
import { isOpenCodeModel, supportsProvider } from "../contracts/harnesses.js";
import {
  researcherConnections,
  targetConnections,
  judgeConnections,
  type SetupDraft,
} from "./drafts.js";

const selectionFields = [
  "connectionId",
  "providerConnectionId",
  "judgeProviderConnectionId",
  "researcherProviderConnectionId",
] as const;

// Older judge requests can include Tableau sites. Preserve their bytes for
// retries, but only model connections participate in review and discovery.
function judgeModelConnections(draft: SetupDraft) {
  return judgeConnections(draft).filter(
    (binding) => binding.provider !== "tableau",
  );
}

// Snapshot only public settings at selection time. A later workspace poll must
// never replace a reviewed endpoint, including one shared by multiple roles.
export function captureSelectedConnections(
  previous: SetupDraft,
  next: SetupDraft,
  available: ConnectionRecord[],
): SetupDraft {
  const changed = selectionFields.filter(
    (field) => previous[field] !== next[field],
  );
  if (!changed.length) return next;
  const selected = new Set(selectionFields.map((field) => next[field]));
  const reviewedSettings = Object.fromEntries(
    Object.entries(previous.reviewedSettings).filter(([id]) =>
      selected.has(id),
    ),
  );
  // Choosing a gateway for a second role cannot approve an older draft's
  // unknown settings for the first role, even if it is temporarily disabled.
  const previousBindings = [
    ...targetConnections(previous),
    ...judgeModelConnections(previous),
    ...researcherConnections(previous),
  ];
  for (const field of changed) {
    const id = next[field];
    if (
      !id ||
      Object.hasOwn(reviewedSettings, id) ||
      previousBindings.some(
        (binding) =>
          binding.connectionId === id && !Object.keys(binding.settings).length,
      )
    )
      continue;
    const connection = available.find((record) => record.id === id);
    if (connection) reviewedSettings[id] = connection.settings;
  }
  return { ...next, reviewedSettings };
}

export function changedConnections(
  bindings: ConnectionBinding[],
  available: ConnectionRecord[],
) {
  return available.filter((connection) =>
    bindings.some(
      (binding) =>
        binding.connectionId === connection.id &&
        binding.provider === connection.provider &&
        canonical(binding.settings) !== canonical(connection.settings),
    ),
  );
}

export function changedSetupConnections(
  draft: SetupDraft,
  available: ConnectionRecord[],
) {
  const managed = draft.targetKind === "managed";
  return changedConnections(
    [
      ...(managed ? targetConnections(draft) : []),
      ...(draft.judge ? judgeModelConnections(draft) : []),
      ...(managed && draft.research ? researcherConnections(draft) : []),
    ],
    available,
  );
}

export function selectJudgeConnection(
  bindings: ConnectionBinding[],
  connectionId: string,
  available: ConnectionRecord[],
): ConnectionBinding[] {
  if (!connectionId) return [];
  if (bindings.some((binding) => binding.connectionId === connectionId))
    return bindings;
  const selected = available.find((item) => item.id === connectionId);
  if (!selected) return bindings;
  const { provider, settings, credentialFields } = selected;
  return [{ connectionId, provider, settings, credentialFields }];
}

export function currentBindings(
  bindings: ConnectionBinding[],
  connection: ConnectionRecord,
) {
  return bindings.map((binding) =>
    binding.connectionId === connection.id
      ? {
          ...binding,
          settings: connection.settings,
          credentialFields: connection.credentialFields,
        }
      : binding,
  );
}

export function updateSetupConnection(
  draft: SetupDraft,
  connection: ConnectionRecord,
): SetupDraft {
  const judge = draft.originalJudge;
  const researcher = draft.originalResearcher;
  return {
    ...draft,
    reviewedSettings: selectionFields.some(
      (field) => draft[field] === connection.id,
    )
      ? { ...draft.reviewedSettings, [connection.id]: connection.settings }
      : draft.reviewedSettings,
    originalConnections: currentBindings(draft.originalConnections, connection),
    originalJudge:
      judge?.agent && connection.provider !== "tableau"
        ? {
            ...judge,
            agent: {
              ...judge.agent,
              connections: currentBindings(judge.agent.connections, connection),
            },
          }
        : judge,
    originalResearcher: researcher
      ? {
          ...researcher,
          connections: currentBindings(researcher.connections, connection),
        }
      : researcher,
  };
}

export function credentialModels(
  resources: Json | undefined,
  harness: string,
  provider: string,
) {
  if (
    !resources ||
    typeof resources !== "object" ||
    Array.isArray(resources) ||
    !Array.isArray(resources.models)
  )
    return { models: [], omitted: 0 };
  const models = resources.models.flatMap((item) => {
    if (
      !item ||
      typeof item !== "object" ||
      Array.isArray(item) ||
      typeof item.id !== "string"
    )
      return [];
    // OpenCode consumes the first component. The gateway ID can itself
    // start with the same provider name.
    const id = harness === "opencode" ? `${provider}/${item.id}` : item.id;
    if (harness === "opencode" && !isOpenCodeModel(id)) return [];
    return [
      {
        id,
        name: typeof item.name === "string" ? item.name : item.id,
        provider,
      },
    ];
  });
  return { models, omitted: resources.models.length - models.length };
}

// A rotation invalidates discovery without changing any frozen binding.
export function discoveryExpectation({
  provider,
  settings,
  revision,
}: ConnectionRecord): ConnectionExpectation {
  return { provider, settings, revision };
}

export function useRoleCatalog(
  catalog: RuntimeCatalog | undefined,
  harness: string,
  connectionId: string,
  provider: string,
  enabled: boolean,
  expected: ConnectionExpectation | undefined,
  refresh = 0,
) {
  const resource = useResource(
    "connections.test",
    { connectionId, expected },
    undefined,
    enabled &&
      !!connectionId &&
      expected?.provider === provider &&
      supportsProvider(harness, provider),
    String(refresh),
  );
  const { models, omitted } = credentialModels(
    resource.error ? undefined : resource.data?.resources,
    harness,
    provider,
  );
  return {
    catalog: {
      harnesses: catalog?.harnesses ?? [],
      maxConcurrency: catalog?.maxConcurrency,
      connectionModels: connectionId ? models : undefined,
    },
    error:
      resource.error ??
      (resource.data && !resource.data.ok
        ? new Error(resource.data.message)
        : omitted
          ? new Error(
              `Some model IDs are hidden because ${harness} cannot use them.`,
            )
          : undefined),
  };
}
