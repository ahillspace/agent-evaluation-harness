import { JsonEditor } from "./json-editor.js";
import { modelSettingsGuide } from "./json-guides.js";
import { validateModelSettings } from "../contracts/model-settings.js";
import type {
  BankSummary,
  BankDetail,
  EvaluatorRevision,
  WorkspaceView,
} from "../contracts.js";
import { judgeEvidenceRequirement } from "../contracts/answer-only-judge.js";
import type { SetupDraftProps } from "./setup-types.js";
import {
  type ModelCatalog,
  ModelFields,
  RoleProvider,
} from "./model-fields.js";
import { Field } from "./ui.js";
import { JevConfiguration } from "./jev-configuration.js";
import { objectJson, judgeSystemPrompt, toggleJev } from "./drafts.js";
import { JudgeInstructions } from "./judge-instructions.js";

export function EvaluationSettings({
  draft,
  set,
  setDraft,
  catalog,
  bankRecord,
  evaluatorRevisions,
  connections,
  bankDetail,
}: SetupDraftProps & {
  catalog?: ModelCatalog;
  bankRecord?: BankSummary;
  evaluatorRevisions: EvaluatorRevision[];
  connections: WorkspaceView["connections"];
  bankDetail?: BankDetail;
}) {
  const canOmitRequirement =
    draft.judgeEvidenceRequirement === undefined ||
    (draft.originalJudge &&
      draft.originalJudge.evidenceRequirement === undefined);
  return (
    <>
      <div className="form-grid">
        <Field
          label="Repetitions"
          help="Each repetition evaluates the entire selected question set using the same frozen configuration."
        >
          <input
            aria-label="Repetitions"
            type="number"
            min="1"
            max="100"
            value={draft.repetitions}
            onChange={(event) => set("repetitions", Number(event.target.value))}
          />
        </Field>
        <Field
          label="Evaluator revision"
          help="The selected published evaluator is frozen at launch. Later revisions do not change this run."
        >
          <select
            aria-label="Evaluator revision"
            value={draft.evaluatorRevisionId}
            onChange={(event) => set("evaluatorRevisionId", event.target.value)}
          >
            <option value="">Active evaluator at launch</option>
            {evaluatorRevisions
              .filter((item) => item.bankId === bankRecord?.id)
              .map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name} · revision {item.number}
                </option>
              ))}
          </select>
        </Field>
      </div>
      <div className="form-grid">
        <Field
          label="Question timeout (seconds)"
          help="Maximum time for one question attempt. External requests stop waiting at this deadline, but remote work might continue."
        >
          <input
            aria-label="Question timeout"
            type="number"
            min={draft.targetKind === "external" ? 1 : 0.1}
            max={draft.targetKind === "external" ? 600 : 3600}
            step="0.001"
            value={
              draft.timeoutSeconds ??
              (draft.targetKind === "external" ? 120 : 300)
            }
            onChange={(event) =>
              set("timeoutSeconds", Number(event.target.value))
            }
          />
        </Field>
        <Field
          label="Concurrent questions"
          help="The application and runtime enforce capacity. Start with one for a readable observation trace."
        >
          <input
            aria-label="Concurrent questions"
            type="number"
            min="1"
            max={catalog?.maxConcurrency ?? 8}
            value={draft.concurrency}
            onChange={(event) => set("concurrency", Number(event.target.value))}
          />
        </Field>
      </div>
      <details className="disclosure">
        <summary>Advanced execution limits</summary>
        <Field
          label="Maximum recorded output (bytes)"
          help="The runtime stops an attempt that exceeds this output limit. The value is frozen and preserved when you reuse the run."
        >
          <input
            aria-label="Maximum recorded output"
            type="number"
            min="1024"
            max="16000000"
            value={draft.maxOutputBytes}
            onChange={(event) =>
              set("maxOutputBytes", Number(event.target.value))
            }
          />
        </Field>
      </details>
      <div className="divider" />
      <h3>Optional judging</h3>
      <p className="subtle">
        Deterministic evaluation always runs. Additional judges record
        independent assessments and can incur model usage.
      </p>
      <label className="check-row">
        <input
          type="checkbox"
          checked={draft.judge}
          onChange={(event) => set("judge", event.target.checked)}
        />
        <span>
          <strong>Add an LLM judge</strong>
          <small>
            Separate from deterministic accuracy. Disabled means no judge calls.
          </small>
        </span>
      </label>
      {draft.judge && (
        <Field
          label="Judge evidence requirements"
          help="The judge compares the answer with the reference. It receives no internal activity. External agents require answer-only judging."
        >
          <select
            aria-label="Judge evidence requirements"
            value={draft.judgeEvidenceRequirement ?? ""}
            onChange={(event) =>
              set(
                "judgeEvidenceRequirement",
                (event.target.value ||
                  undefined) as typeof draft.judgeEvidenceRequirement,
              )
            }
          >
            {canOmitRequirement && (
              <option value="">
                {judgeEvidenceRequirement({
                  instructions: draft.judgeInstructions,
                  agent: {
                    systemPrompt: judgeSystemPrompt(
                      draft.originalJudge,
                      draft.judgeInstructions,
                    ),
                  },
                }) === "answer"
                  ? "No declaration (answer only)"
                  : "No declaration (unspecified)"}
              </option>
            )}
            <option value="answer">Answer evidence only</option>
            {draft.judgeEvidenceRequirement === "internal-activity" && (
              <option value="internal-activity" disabled>
                Internal activity unavailable. Choose answer evidence.
              </option>
            )}
            <option value="unspecified">Unspecified</option>
          </select>
        </Field>
      )}
      {draft.judge && (
        <>
          <ModelFields
            prefix="Judge "
            catalog={catalog}
            harness={draft.judgeHarness}
            model={draft.judgeModel}
            onHarness={(value) => set("judgeHarness", value)}
            onModel={(value) => set("judgeModel", value)}
          />
          <JudgeInstructions
            original={draft.originalJudge}
            value={draft.judgeInstructions}
            onChange={(value) => set("judgeInstructions", value)}
          />
          <RoleProvider
            harness={draft.judgeHarness}
            label="Judge authentication"
            connections={connections}
            value={draft.judgeProviderConnectionId}
            onChange={(id, provider) =>
              setDraft((value) => ({
                ...value,
                judgeProviderConnectionId: id,
                judgeProviderConnectionProvider: provider,
              }))
            }
          />
          <details className="disclosure">
            <summary>Advanced judge settings</summary>
            <Field
              label="Judge model settings"
              help="These settings belong to the judge independently of the target agent. The judge receives no target tools."
            >
              <JsonEditor
                parse={objectJson}
                label="Judge model settings"
                value={draft.judgeSettings}
                onChange={(value) => set("judgeSettings", value)}
                guide={modelSettingsGuide(draft.judgeHarness)}
                validate={(value) => {
                  validateModelSettings(
                    draft.judgeHarness,
                    value,
                    draft.judgeModel,
                  );
                }}
              />
            </Field>
          </details>
        </>
      )}
      <div className="divider" />
      <label className="check-row">
        <input
          type="checkbox"
          aria-label="Add Jev classification judge"
          checked={draft.jevEnabled}
          onChange={(event) => {
            const enabled = event.target.checked;
            setDraft((value) => toggleJev(value, enabled, connections));
          }}
        />
        <span>
          <strong>Add Jev classification judge</strong>
          <small>Enable independently of the LLM judge, or use both.</small>
        </span>
      </label>
      {draft.jevEnabled && (
        <JevConfiguration
          value={draft.jevSelection}
          onChange={(value) => set("jevSelection", value)}
          connections={connections}
          bank={bankDetail}
        />
      )}
    </>
  );
}
