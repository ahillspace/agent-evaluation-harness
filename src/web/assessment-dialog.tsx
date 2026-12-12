import { useRef, useState } from "react";
import {
  judgeSchema,
  type AgentConfig,
  type JevJudgeSelection,
  type RunView,
  type WorkspaceView,
} from "../contracts.js";
import { useResource } from "./api.js";
import { submitAssessment } from "./assessment-submission.js";
import { useBankDetail } from "./bank-detail.js";
import { JevConfiguration } from "./jev-configuration.js";
import {
  ChangedConnection,
  ModelFields,
  RoleProvider,
} from "./model-fields.js";
import { ReferenceSelector } from "./reference-selector.js";
import { ErrorNotice, Field, Modal } from "./ui.js";
import { JsonEditor } from "./json-editor.js";
import { modelSettingsGuide } from "./json-guides.js";
import { validateModelSettings } from "../contracts/model-settings.js";
import {
  objectJson,
  hasConnection,
  judgeSystemPrompt,
  roleSettings,
} from "./drafts.js";
import { JudgeInstructions } from "./judge-instructions.js";
import {
  useRoleCatalog,
  discoveryExpectation,
  changedConnections,
  currentBindings,
  selectJudgeConnection,
} from "./setup-discovery.js";

export function AssessmentDialog({
  view,
  workspace,
  onClose,
  onSaved,
}: {
  view: RunView;
  workspace?: WorkspaceView;
  onClose: () => void;
  onSaved: (id: string, dismissed: boolean) => void;
}) {
  const { run } = view;
  const dismissed = useRef(false);
  const bank = useBankDetail(run.manifest.bank.bankId);
  const [source, setSource] = useState<"deterministic" | "llm" | "jev">(
    "deterministic",
  );
  const [name, setName] = useState("");
  const [evaluatorId, setEvaluatorId] = useState(run.manifest.evaluator.id);
  const [referenceId, setReferenceId] = useState("");
  const [agent, setAgent] = useState<Omit<AgentConfig, "systemPrompt">>(
    () =>
      run.manifest.judge.agent ?? {
        harness: "codex",
        model: "",
        settings: {},
        tools: [],
        connections: [],
      },
  );
  const [instructions, setInstructions] = useState(
    run.manifest.judge.instructions ?? judgeSchema.parse({}).instructions,
  );
  const [settings, setSettings] = useState(
    JSON.stringify(agent.settings, null, 2),
  );
  const runtime = useResource(
    "runtime.discover",
    {},
    undefined,
    source === "llm",
  );
  const available = workspace?.connections ?? [];
  const binding = agent.connections.find((item) => item.provider !== "tableau");
  const current = available.find((item) => item.id === binding?.connectionId);
  const changed = changedConnections(binding ? [binding] : [], available);
  const missing =
    binding &&
    !hasConnection(available, binding.provider, binding.connectionId);
  const judgeCatalog = useRoleCatalog(
    runtime.data ?? workspace?.runtime,
    agent.harness,
    binding?.connectionId ?? "",
    binding?.provider ?? "",
    source === "llm" && !changed.length && !missing,
    current && discoveryExpectation(current),
  );
  const [answerOnly, setAnswerOnly] = useState(
    run.manifest.judge.evidenceRequirement !== "internal-activity",
  );
  const [jev, setJev] = useState<JevJudgeSelection>(() => ({
    connectionId: run.manifest.jevJudge?.connection.connectionId ?? "",
    model: run.manifest.jevJudge?.model ?? "jev-1.13.0",
    profileRevisionId: run.manifest.jevJudge?.profile.id,
  }));
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const updateConnections = (connections: AgentConfig["connections"]) => {
    setAgent({ ...agent, connections });
    setError(null);
  };
  const canJudge = view.results.some((result) => result.status === "completed");
  const create = async () => {
    setPending(true);
    setError(null);
    try {
      const result = await submitAssessment(
        workspace?.workspaceId,
        "runs.assess",
        {
          runId: run.id,
          name: name.trim(),
          source,
          evaluatorRevisionId: evaluatorId,
          bankRevisionId: referenceId || undefined,
          judge:
            source === "llm"
              ? {
                  enabled: true,
                  instructions,
                  evidenceRequirement: "answer",
                  agent: {
                    ...agent,
                    systemPrompt: judgeSystemPrompt(
                      run.manifest.judge,
                      instructions,
                    ),
                    settings: roleSettings(
                      settings,
                      binding?.connectionId ?? "",
                    ),
                  },
                }
              : undefined,
          jevJudge: source === "jev" ? jev : undefined,
        },
        run.manifest.judge,
      );
      onSaved(result.id, dismissed.current);
    } catch (cause) {
      setError(cause);
    } finally {
      setPending(false);
    }
  };
  return (
    <Modal
      title="Score saved answers"
      onClose={() => {
        dismissed.current = true;
        onClose();
      }}
    >
      <p className="subtle">
        Create a named score from recorded answers without running the agent
        again. Earlier scores stay available. Model judges use your selected
        provider and can incur usage charges.
      </p>
      <ErrorNotice
        error={error ?? bank.error ?? runtime.error ?? judgeCatalog.error}
      />
      {pending && (
        <p className="notice" role="status">
          Your assessment saves as it progresses. You can close this window and
          follow it in Saved score.
        </p>
      )}
      <fieldset className="judge-fieldset stack" disabled={pending}>
        <Field label="Score name">
          <input
            aria-label="Score name"
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder="For example, reviewed rules or Jev assessment"
          />
        </Field>
        <Field label="Evaluation method">
          <select
            aria-label="Evaluation method"
            value={source}
            onChange={(event) => setSource(event.target.value as typeof source)}
          >
            <option value="deterministic">Answer rules</option>
            <option value="jev">Jev</option>
            <option value="llm">LLM judge</option>
          </select>
        </Field>
        <Field
          label="Published evaluation standard"
          help={
            source === "llm"
              ? "This standard determines which questions are excluded from the judge's assessment."
              : "This standard sets the comparison rules and determines which questions are excluded."
          }
        >
          <select
            aria-label="Published evaluation standard"
            value={evaluatorId}
            onChange={(event) => setEvaluatorId(event.target.value)}
          >
            {(bank.data?.evaluatorRevisions ?? [run.manifest.evaluator]).map(
              (item) => (
                <option key={item.id} value={item.id}>
                  {item.name} · revision {item.number}
                </option>
              ),
            )}
          </select>
        </Field>
        <ReferenceSelector
          revisions={bank.data?.revisions ?? []}
          value={referenceId}
          onChange={setReferenceId}
        />
        {source === "jev" && (
          <JevConfiguration
            value={jev}
            onChange={setJev}
            connections={workspace?.connections ?? []}
            bank={bank.data ?? undefined}
          />
        )}
        {source === "llm" && (
          <>
            <ModelFields
              prefix="Judge "
              catalog={judgeCatalog.catalog}
              harness={agent.harness}
              model={agent.model}
              onHarness={(harness) => setAgent({ ...agent, harness })}
              onModel={(model) => setAgent({ ...agent, model })}
            />
            {!runtime.data && !runtime.error && (
              <p className="subtle" role="status">
                Discovering available judge models...
              </p>
            )}
            {changed.map((connection) => (
              <ChangedConnection
                key={connection.id}
                connection={connection}
                onUse={() =>
                  updateConnections(
                    currentBindings(agent.connections, connection),
                  )
                }
              />
            ))}
            <RoleProvider
              label="Judge authentication"
              harness={agent.harness}
              connections={available}
              value={binding?.connectionId ?? ""}
              onChange={(connectionId) =>
                updateConnections(
                  selectJudgeConnection(
                    agent.connections,
                    connectionId,
                    available,
                  ),
                )
              }
            />
            {missing && (
              <p className="warning">
                Restore the judge connection and its credentials in Settings or
                choose another account.
              </p>
            )}
            <JudgeInstructions
              original={run.manifest.judge}
              value={instructions}
              onChange={setInstructions}
            />
            <p className="subtle">
              The judge compares the submitted answer with the reference. It
              receives no internal activity.
            </p>
            {run.manifest.judge.evidenceRequirement === "internal-activity" && (
              <label className="check-row">
                <input
                  type="checkbox"
                  checked={answerOnly}
                  onChange={(event) => setAnswerOnly(event.target.checked)}
                />
                Replace the saved activity requirement with answer evidence.
              </label>
            )}
            <details className="disclosure">
              <summary>Advanced judge settings</summary>
              <JsonEditor
                parse={objectJson}
                label="Judge model settings"
                value={settings}
                onChange={setSettings}
                guide={modelSettingsGuide(agent.harness)}
                validate={(value) =>
                  validateModelSettings(agent.harness, value, agent.model)
                }
              />
            </details>
          </>
        )}
        {!canJudge && (
          <p className="subtle">
            Record at least one completed answer before creating another score.
          </p>
        )}
        <button
          className="button primary"
          disabled={
            !canJudge ||
            !name.trim() ||
            (source === "llm" &&
              (!answerOnly ||
                !agent.model.trim() ||
                missing ||
                changed.length > 0)) ||
            (source === "jev" &&
              !hasConnection(
                workspace?.connections ?? [],
                "typesafe",
                jev.connectionId,
              ))
          }
          onClick={() => {
            void create();
          }}
        >
          {pending ? "Assessing saved answers..." : "Create saved score"}
        </button>
      </fieldset>
    </Modal>
  );
}
