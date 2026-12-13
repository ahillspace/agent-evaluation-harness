import { useTargetSaving } from "./external-catalog.js";
import { ExternalAgentPicker } from "./external-agents.js";
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type SetStateAction,
} from "react";
import type { RuntimeCatalog, WorkspaceView } from "../contracts.js";
import { command, navigate, useResource } from "./api.js";
import { useBankDetail } from "./bank-detail.js";
import { initialSetup, reviewToolNames, type SetupDraft } from "./drafts.js";
import { parseToolCatalog } from "./tools.js";

import { AgentSettings } from "./agent-settings.js";
import { EvaluationSettings } from "./evaluation-settings.js";
import { RunQuestions } from "./run-questions.js";
import { RunTools } from "./run-tools.js";
import { ResearchSettings } from "./research-settings.js";
import { Empty, ErrorNotice, Field, Help, Icon, PageHeading } from "./ui.js";
import {
  setupDraftKey,
  decodeSetupDraft,
  encodeSetupDraft,
  clearSetupDraft,
  prepareSetupLaunch,
  reserveLaunchKey,
  selectedQuestionIds,
} from "./setup-draft.js";
import {
  useRoleCatalog,
  discoveryExpectation,
  captureSelectedConnections,
  changedSetupConnections,
  updateSetupConnection,
} from "./setup-discovery.js";
import { ChangedConnection } from "./model-fields.js";
import { hydrateSetupSource } from "./setup-source.js";

const sections = [
  ["agent", "Agent under test", "Choose what to evaluate"],
  ["questions", "Questions", "Choose the evaluation basis"],
  ["tools", "Tools", "Define available capabilities"],
  ["evaluation", "Evaluation", "Repeats, limits, and judging"],
  ["research", "Research", "Optional agent improvements"],
] as const;
export function Setup({
  workspace,
  refresh,
  sourceRunId,
  blueprintId,
  copyId,
}: {
  workspace: WorkspaceView;
  refresh: () => void;
  sourceRunId?: string;
  blueprintId?: string;
  copyId?: string;
}) {
  const storageKey = setupDraftKey(workspace.workspaceId);
  const origin = sourceRunId
    ? `run:${sourceRunId}`
    : blueprintId
      ? `blueprint:${blueprintId}`
      : "";
  const source = origin && copyId ? `${origin}:${copyId}` : origin;
  const [saved] = useState(() => {
    try {
      return storageKey
        ? decodeSetupDraft(sessionStorage.getItem(storageKey))
        : undefined;
    } catch {
      return undefined;
    }
  });
  const restoreSaved = !!saved && (!source || saved.source === source);
  const [draft, setDraft] = useState<SetupDraft>(() =>
    restoreSaved ? saved!.draft : initialSetup(),
  );
  const [section, setSection] = useState<string>(() =>
    restoreSaved ? saved!.section : "agent",
  );
  const [draftSource, setDraftSource] = useState(source || saved?.source || "");
  const [sourceStatus, setSourceStatus] = useState<
    "loading" | "failed" | "ready"
  >(!source || restoreSaved ? "ready" : "loading");
  const draftReady = sourceStatus === "ready";
  const activeDraft = useRef<SetupDraft | null>(null);
  useLayoutEffect(() => {
    activeDraft.current = draft;
    return () => {
      activeDraft.current = null;
    };
  }, [draft]);
  const [storageError, setStorageError] = useState<unknown>(null);
  const [runtime, setRuntime] = useState<RuntimeCatalog | undefined>(
    workspace.runtime,
  );
  const [modelsError, setModelsError] = useState<unknown>(null);
  const [error, setError] = useState<unknown>(null);
  const [pending, setPending] = useState(false);
  const [externalEdit, setExternalEdit] = useState(false);
  // A page reload can lose the save response after the catalog has changed.
  const reviewExternalSave =
    draft.targetKind === "external" && draft.externalSavePending;
  const targetSaving = useTargetSaving(
    draft.targetKind === "external" ? draft.externalTarget : undefined,
    draft.externalRecordId,
  );
  const [toolsRefresh, setToolsRefresh] = useState(0);
  const [modelsRefresh, setModelsRefresh] = useState(0);
  const [discoveringModels, setDiscoveringModels] = useState(false);
  const [modelFocused, setModelFocused] = useState(false);
  const changed = changedSetupConnections(draft, workspace.connections);
  // The runtime can change between workspace polls. Include the reviewed
  // public configuration in both the probe request and its resource key.
  const expected = (id: string) => {
    const current = workspace.connections.find(
      (connection) => connection.id === id,
    );
    return current && discoveryExpectation(current);
  };
  const canDiscover = (id: string) =>
    draftReady &&
    workspace.banks.length > 0 &&
    workspace.connections.some(
      (connection) => connection.id === id && connection.hasCredentials,
    ) &&
    !changed.some((connection) => connection.id === id);
  const managed = draft.targetKind === "managed";
  const reviewTools = managed && draft.toolsAsJson === undefined;
  const discoverLocal =
    draftReady &&
    workspace.banks.length > 0 &&
    (draft.judge ||
      (managed &&
        Boolean(
          modelFocused ||
          modelsRefresh ||
          draft.model ||
          draft.providerConnectionId ||
          draft.research,
        )));
  const discoverTableau = managed && canDiscover(draft.connectionId);
  const agentCatalog = useRoleCatalog(
    runtime,
    draft.harness,
    draft.providerConnectionId,
    draft.providerConnectionProvider,
    managed && canDiscover(draft.providerConnectionId),
    expected(draft.providerConnectionId),
    modelsRefresh,
  );
  const judgeCatalog = useRoleCatalog(
    runtime,
    draft.judgeHarness,
    draft.judgeProviderConnectionId,
    draft.judgeProviderConnectionProvider,
    draft.judge && canDiscover(draft.judgeProviderConnectionId),
    expected(draft.judgeProviderConnectionId),
    modelsRefresh,
  );
  const researchCatalog = useRoleCatalog(
    runtime,
    draft.researcherHarness,
    draft.researcherProviderConnectionId,
    draft.researcherProviderConnectionProvider,
    managed &&
      draft.research &&
      canDiscover(draft.researcherProviderConnectionId),
    expected(draft.researcherProviderConnectionId),
    modelsRefresh,
  );
  const editDraft = (action: SetStateAction<SetupDraft>) =>
    setDraft((previous) =>
      captureSelectedConnections(
        previous,
        typeof action === "function" ? action(previous) : action,
        workspace.connections,
      ),
    );
  const set = <K extends keyof SetupDraft>(key: K, value: SetupDraft[K]) =>
    editDraft((previous) => ({ ...previous, [key]: value }));
  const discoverTools = () => {
    setToolsRefresh((value) => value + 1);
  };
  const tools = useResource(
    "connections.test",
    {
      connectionId: draft.connectionId,
      expected: expected(draft.connectionId),
    },
    undefined,
    discoverTableau,
    String(toolsRefresh),
  );
  const discoveredTools = useMemo(
    () => parseToolCatalog(tools.data?.ok ? tools.data.tools : undefined),
    [tools.data],
  );
  const discoveringTools = discoverTableau && !tools.data && !tools.error;
  const toolsError =
    tools.error ??
    (tools.data && !tools.data.ok
      ? new Error(tools.data.message)
      : tools.data && !discoveredTools.length
        ? new Error(
            "The connection returned no tools. Inspect connection discovery in Settings.",
          )
        : undefined);
  useEffect(() => {
    setModelsError(null);
    if (!discoverLocal) {
      setDiscoveringModels(false);
      return;
    }
    const controller = new AbortController();
    setDiscoveringModels(true);
    void command("runtime.discover", {}, controller.signal)
      .then((value) => {
        if (!controller.signal.aborted) setRuntime(value);
      })
      .catch((cause) => {
        if (!controller.signal.aborted) setModelsError(cause);
      })
      .finally(() => {
        if (!controller.signal.aborted) setDiscoveringModels(false);
      });
    return () => controller.abort();
  }, [
    draft.targetKind,
    draft.harness,
    draft.judge,
    draft.judgeHarness,
    draft.research,
    draft.researcherHarness,
    discoverLocal,
    modelsRefresh,
  ]);
  useEffect(() => {
    if (!draftReady) return;
    if (!storageKey) {
      setStorageError(
        new Error(
          "Setup cannot be saved until the workspace identity is available.",
        ),
      );
      return;
    }
    try {
      if (
        JSON.stringify(draft) === JSON.stringify(initialSetup()) &&
        section === "agent"
      )
        sessionStorage.removeItem(storageKey);
      else
        sessionStorage.setItem(
          storageKey,
          encodeSetupDraft(draft, section, draftSource),
        );
      setStorageError(null);
    } catch (cause) {
      setStorageError(
        new Error(
          cause instanceof Error && cause.message.includes("credentials")
            ? cause.message
            : "This browser could not save the setup draft. Keep this page open until you start the run.",
        ),
      );
    }
  }, [draft, section, draftSource, draftReady, storageKey]);
  useEffect(() => {
    if (sourceStatus !== "loading") return;
    const controller = new AbortController();
    setError(null);
    const blueprint = blueprintId
      ? workspace.blueprints.find((item) => item.id === blueprintId)
      : undefined;
    void hydrateSetupSource(
      { runId: sourceRunId, blueprint },
      {
        run: async (runId) =>
          (await command("runs.get", { runId }, controller.signal)).run,
        research: async (sessionId) =>
          (await command("research.get", { sessionId }, controller.signal))
            .session.configuration,
      },
    )
      .then((restored) => {
        if (!controller.signal.aborted) {
          setDraft(restored);
          setSourceStatus("ready");
        }
      })
      .catch((cause) => {
        if (controller.signal.aborted) return;
        setError(cause);
        setSourceStatus("failed");
      });
    return () => controller.abort();
  }, [sourceRunId, blueprintId, sourceStatus]);
  const selectedBankId =
    draft.bankId ||
    workspace.banks.find(
      (item) => item.latestRevisionId === draft.bankRevisionId,
    )?.id ||
    "";
  const bankRecord = workspace.banks.find((item) => item.id === selectedBankId);
  const detail = useBankDetail(
    draft.bankRevisionId ? selectedBankId : undefined,
    bankRecord?.latestRevisionId,
  );
  const bank = detail.data?.revisions.find(
    (item) => item.id === draft.bankRevisionId,
  );
  const published = workspace.banks.map((item) => ({
    id: item.latestRevisionId,
    name: item.name,
    number: item.latestRevisionNumber,
    count: item.questionCount,
  }));
  if (bank && !published.some((item) => item.id === bank.id))
    published.push({
      id: bank.id,
      name: bank.name,
      number: bank.number,
      count: bank.questions.length,
    });
  const launch = async () => {
    setPending(true);
    setError(null);
    const route = window.location.hash;
    const stillCurrent = () =>
      activeDraft.current === draft && window.location.hash === route;
    try {
      if (!bank) return;
      const { input, digest } = await prepareSetupLaunch(
        draft,
        draftSource,
        workspace.connections,
        bank.questions,
        storageKey,
      );
      if (!stillCurrent()) return;
      const idempotencyKey = reserveLaunchKey(storageKey, digest);
      let destination: string;
      if ("baseline" in input) {
        const { session } = await command("research.launch", {
          ...input,
          idempotencyKey,
        });
        destination = `/observe/${session.currentRunId}?session=${session.id}`;
      } else {
        const { run } = await command("runs.launch", {
          ...input,
          idempotencyKey,
        });
        destination = `/observe/${run.id}`;
      }
      if (!stillCurrent()) return;
      try {
        if (storageKey) clearSetupDraft(storageKey, idempotencyKey);
      } catch {
        /* The run is already saved by the engine. */
      }
      navigate(destination);
      refresh();
    } catch (cause) {
      if (stillCurrent())
        setError(
          cause instanceof Error &&
            "code" in cause &&
            cause.code === "idempotency_conflict"
            ? new Error(
                "An earlier launch used different settings. Check Results for the original run before starting another evaluation.",
              )
            : cause,
        );
    } finally {
      setPending(false);
    }
  };
  if (sourceStatus === "loading")
    return <div className="loading">Loading frozen run configuration...</div>;
  if (sourceStatus === "failed")
    return (
      <div className="stack">
        <ErrorNotice error={error} />
        <div className="actions">
          <button className="button" onClick={() => setSourceStatus("loading")}>
            Retry loading configuration
          </button>
          <a className="button secondary" href="#/run">
            {saved ? "Return to saved draft" : "Open new setup"}
          </a>
        </div>
      </div>
    );
  return (
    <>
      <PageHeading
        title="New evaluation"
        description="Choose an agent and question bank, then review your evaluation settings."
      >
        <button
          className="button secondary"
          disabled={pending}
          onClick={() => {
            if (!window.confirm("Discard this setup draft and start fresh?"))
              return;
            try {
              if (storageKey) clearSetupDraft(storageKey);
            } catch {
              /* Reported by the persistence effect. */
            }
            setDraft(initialSetup());
            setModelFocused(false);
            setModelsRefresh(0);
            setSection("agent");
            setDraftSource("");
            setError(null);
            navigate("/run");
          }}
        >
          Reset setup
        </button>
      </PageHeading>
      <ErrorNotice error={error} />
      <ErrorNotice error={storageError} />
      {detail.error && (
        <div className="stack">
          <ErrorNotice error={detail.error} />
          <button className="button" onClick={detail.refresh}>
            Retry loading question bank
          </button>
        </div>
      )}
      {changed.map((connection) => (
        <ChangedConnection
          key={connection.id}
          connection={connection}
          onUse={() =>
            setDraft((previous) => updateSetupConnection(previous, connection))
          }
        />
      ))}
      <ErrorNotice error={toolsError} />
      <ErrorNotice error={modelsError} />
      <ErrorNotice
        error={draft.targetKind === "managed" ? agentCatalog.error : undefined}
      />
      <ErrorNotice error={draft.judge ? judgeCatalog.error : undefined} />
      <ErrorNotice error={draft.research ? researchCatalog.error : undefined} />
      {!workspace.banks.length ? (
        <Empty
          title="Create a question bank first"
          action={
            <a className="button primary" href="#/banks">
              Open question banks
              <Icon name="arrow" />
            </a>
          }
        >
          A bank provides the questions and expected answers for a repeatable
          evaluation.
        </Empty>
      ) : (
        <div className="setup-layout" inert={pending}>
          <nav className="setup-nav" aria-label="Run setup sections">
            {sections
              .filter(
                ([id]) =>
                  draft.targetKind === "managed" ||
                  !["tools", "research"].includes(id),
              )
              .map(([id, label, description]) => (
                <button
                  key={id}
                  className={section === id ? "active" : ""}
                  aria-current={section === id ? "step" : undefined}
                  aria-controls="setup-section"
                  disabled={
                    (externalEdit || reviewExternalSave) && section !== id
                  }
                  onClick={() => setSection(id)}
                >
                  <span>
                    <strong>{label}</strong>
                    <small>{description}</small>
                  </span>
                  {["agent", "questions"].includes(id) && (
                    <span title="Required section">*</span>
                  )}
                </button>
              ))}
            <div className="setup-note">
              <Icon name="shield" />
              <p>
                Starting a run freezes the agent, questions, and evaluator.
                Saved evidence stays inspectable.
              </p>
            </div>
          </nav>
          <section
            className="panel setup-main"
            id="setup-section"
            aria-label="Selected setup section"
          >
            <div className="panel-heading">
              <div>
                <span className="eyebrow">
                  {section === "research" ? "Optional" : "Configuration"}
                </span>
                <h2>{sections.find(([id]) => id === section)?.[1]}</h2>
              </div>
              <Help
                label={sections.find(([id]) => id === section)?.[1] ?? "Setup"}
              >
                {
                  {
                    questions:
                      "Choose a question bank and the questions to test. Expected answers stay private to the evaluator.",
                    agent:
                      draft.targetKind === "external"
                        ? "Select a deployed HTTP agent. Its own system controls models, instructions, and tools. This app evaluates the answers."
                        : "Configure the agent that answers your questions. Choose its model, sign-in method, and instructions. This is separate from the researcher and judges.",
                    tools:
                      "Choose a saved Tableau connection and the actions the agent can use. The app manages the MCP server. A resource ID guides the agent; it does not restrict access.",
                    evaluation:
                      "Choose how often to repeat each question and how long to wait. Deterministic grading always runs. Optional judges record separate assessments.",
                    research:
                      "Optionally let a researcher improve the tested agent after its baseline run. Questions stay fixed. Choose what the researcher can change and when it must stop.",
                  }[section]
                }
              </Help>
            </div>
            <div className="panel-body stack">
              {section === "questions" && (
                <RunQuestions
                  draft={draft}
                  set={set}
                  setDraft={editDraft}
                  bank={bank}
                  published={published}
                  workspace={workspace}
                />
              )}
              {section === "agent" && (
                <>
                  {draft.targetKind === "managed" && (
                    <button
                      className="button"
                      disabled={discoveringModels}
                      onClick={() => {
                        setModelsRefresh((value) => value + 1);
                        setRuntime(undefined);
                      }}
                    >
                      {discoveringModels
                        ? "Discovering models..."
                        : "Refresh available models"}
                    </button>
                  )}
                  <Field
                    label="Agent type"
                    help="Configure a local agent here, or evaluate answers from an agent deployed behind an HTTP endpoint."
                  >
                    <select
                      aria-label="Agent ownership"
                      disabled={externalEdit}
                      value={draft.targetKind}
                      onChange={(event) =>
                        setDraft((value) => ({
                          ...value,
                          targetKind: event.target.value as
                            "managed" | "external",
                          research: false,
                        }))
                      }
                    >
                      <option value="managed">Configure an agent</option>
                      <option value="external">Use an external agent</option>
                    </select>
                  </Field>
                  {draft.targetKind === "external" ? (
                    <ExternalAgentPicker
                      target={draft.externalTarget}
                      recordId={draft.externalRecordId}
                      onLaunchBlocked={setExternalEdit}
                      reviewRequired={reviewExternalSave}
                      onSaveStart={() => set("externalSavePending", true)}
                      onChange={(externalTarget, externalRecordId) =>
                        editDraft((previous) => ({
                          ...previous,
                          externalTarget,
                          externalRecordId,
                          externalSavePending: undefined,
                        }))
                      }
                    />
                  ) : (
                    <AgentSettings
                      draft={draft}
                      set={set}
                      catalog={agentCatalog.catalog}
                      onModelFocus={() => setModelFocused(true)}
                      connections={workspace.connections}
                    />
                  )}
                </>
              )}
              {section === "tools" && draft.targetKind === "managed" && (
                <RunTools
                  workspace={workspace}
                  draft={draft}
                  set={set}
                  discoveredTools={discoveredTools}
                  discoveringTools={discoveringTools}
                  discoverTools={discoverTools}
                  reviewRequired={changed.some(
                    (connection) => connection.id === draft.connectionId,
                  )}
                />
              )}
              {section === "evaluation" && (
                <EvaluationSettings
                  bankDetail={detail.data ?? undefined}
                  draft={draft}
                  set={set}
                  setDraft={editDraft}
                  catalog={judgeCatalog.catalog}
                  bankRecord={bankRecord}
                  evaluatorRevisions={detail.data?.evaluatorRevisions ?? []}
                  connections={workspace.connections}
                />
              )}
              {section === "research" && (
                <ResearchSettings
                  draft={draft}
                  set={set}
                  setDraft={editDraft}
                  catalog={researchCatalog.catalog}
                  connections={workspace.connections}
                />
              )}
            </div>
            <footer className="setup-footer">
              <span>
                {reviewTools
                  ? reviewToolNames
                  : bank
                    ? `${selectedQuestionIds(draft, bank.questions).length} questions × ${draft.repetitions} repetitions`
                    : detail.error
                      ? "Could not load the question bank"
                      : draft.bankRevisionId
                        ? "Loading question bank..."
                        : "Choose a question bank"}
              </span>
              <button
                className="button primary"
                disabled={
                  pending ||
                  externalEdit ||
                  reviewExternalSave ||
                  reviewTools ||
                  targetSaving ||
                  !draftReady ||
                  changed.length > 0 ||
                  !bank ||
                  (draft.questionSelection === "selected" &&
                    !draft.questionIds.length) ||
                  (draft.targetKind === "external"
                    ? !draft.externalTarget
                    : !draft.model.trim())
                }
                onClick={() => {
                  void launch();
                }}
              >
                <Icon name="run" size={16} />
                {pending
                  ? "Starting..."
                  : draft.research
                    ? "Start research"
                    : "Start run"}
              </button>
            </footer>
          </section>
        </div>
      )}
    </>
  );
}
