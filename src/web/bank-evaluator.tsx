import { useEffect, useMemo, useState } from "react";
import {
  evaluatorSettingsSchema,
  type BankDetail,
  type EvaluatorDraft,
  type EvaluatorRevision,
  type EvaluatorSettings,
  type EvaluationPreview,
  type CalibrationReport,
  type WorkspaceView,
} from "../contracts.js";
import { command, useResource } from "./api.js";
import { parseExactJson } from "../contracts/json-numbers.js";
import { EvaluatorPreview } from "./evaluator-preview.js";
import { EvaluatorPolicy } from "./evaluator-policy.js";
import { CalibrationResults } from "./calibration-results.js";
import {
  ReferenceSelector,
  ReferencePolicyWarning,
} from "./reference-selector.js";
import { ErrorNotice, Field, Help, Icon, date, SectionIntro } from "./ui.js";

export function formatOrderingKeys(keys?: string[]): string {
  if (!keys) return "";
  return keys.some(
    (key) => key.startsWith("[") || /[,\r\n]/.test(key) || key.trim() !== key,
  )
    ? JSON.stringify(keys)
    : keys.join(", ");
}

export function parseOrderingKeys(text: string, original?: string[]): unknown {
  if (text === formatOrderingKeys(original)) return original;
  const value = text.trim();
  if (!value) return undefined;
  return value.startsWith("[")
    ? JSON.parse(value)
    : value.split(",").map((key) => key.trim());
}

function editorInputs(draft: EvaluatorDraft | null, active: EvaluatorSettings) {
  const settings = draft?.settings ?? active;
  return {
    name: draft?.name ?? "Updated evaluator",
    settings,
    overrides: JSON.stringify(settings.questionOverrides, null, 2),
    orderingKeys: formatOrderingKeys(settings.orderBy),
    columnAliases: JSON.stringify(settings.columnAliases ?? {}, null, 2),
    columnRules: JSON.stringify(settings.columnRules ?? {}, null, 2),
    topK: settings.topK ? JSON.stringify(settings.topK, null, 2) : "",
    cases: JSON.stringify(settings.calibrationExamples ?? [], null, 2),
    referenceId: "",
    runIds: [] as string[],
  };
}

type Inputs = ReturnType<typeof editorInputs>;

export function BankEvaluator({
  workspace,
  loadError,
  refreshing,
  refresh,
}: {
  workspace: Pick<WorkspaceView, "runs" | "totalRuns"> &
    Pick<
      BankDetail,
      "bank" | "evaluatorRevisions" | "evaluatorDrafts" | "revisions"
    >;
  loadError?: Error | null;
  refreshing?: boolean;
  refresh: () => void;
}) {
  const { bank, evaluatorRevisions: revisions } = workspace;
  const bankId = bank.id;
  const listed = revisions.find(
    (item) => item.id === bank.activeEvaluatorRevisionId,
  );
  // The write can finish before either catalog read. Use its confirmed settings
  // for any new edits and wait for fresh bank detail before another write.
  const [activated, setActivated] = useState<EvaluatorRevision | null>(null);
  const active = activated ?? listed;
  const drafts = workspace.evaluatorDrafts
    .filter((item) => item.bankId === bankId && !item.publishedRevisionId)
    .reverse()
    .sort(
      (a, b) =>
        (b.saveOrder ?? 0) - (a.saveOrder ?? 0) ||
        b.updatedAt.localeCompare(a.updatedAt),
    );
  const [draft, setDraft] = useState<EvaluatorDraft | null>(drafts[0] ?? null);
  const [edits, setEdits] = useState<{ inputs: Inputs; base: number } | null>(
    null,
  );
  const initial = useMemo(
    () => active && editorInputs(draft, active.settings),
    [draft, active],
  );
  const inputs = edits?.inputs ?? initial;
  const [offset, setOffset] = useState(0);
  const page = useResource(
    "runs.list",
    { offset, limit: 100 },
    undefined,
    offset > 0,
  );
  const runs = (offset ? page.data?.runs : workspace.runs)?.filter(
    (run) => run.bankId === bankId,
  );
  const totalRuns = page.data?.total ?? workspace.totalRuns;
  const [error, setError] = useState<unknown>(null);
  const [pending, setPending] = useState("");
  const busy = !!pending || refreshing || !!activated;
  useEffect(() => {
    if (!activated || refreshing || loadError || !listed) return;
    if (activated.id !== listed.id)
      setError(
        new Error(
          "The active evaluator changed again. Review the latest settings before publishing.",
        ),
      );
    setActivated(null);
  }, [activated, refreshing, loadError, listed]);
  const [report, setReport] = useState<{
    inputs: Inputs;
    activeId: string;
    preview?: EvaluationPreview;
    calibration?: CalibrationReport;
  } | null>(null);
  if (loadError || !listed || !active || !inputs)
    return (
      <>
        <ErrorNotice
          error={loadError ?? new Error("The active evaluator is unavailable.")}
        />
        <button className="text-button" onClick={refresh}>
          Retry loading evaluator
        </button>
      </>
    );
  const {
    name,
    settings,
    orderingKeys,
    overrides,
    columnAliases,
    columnRules,
    topK,
    cases,
    referenceId,
    runIds,
  } = inputs;
  const setInputs = (inputs: Inputs) =>
    setEdits({ inputs, base: edits?.base ?? active.number });
  const setSettings = (settings: EvaluatorSettings) =>
    setInputs({ ...inputs, settings });
  const stale = !draft && edits && edits.base !== active.number;
  // A response can arrive after the author edits an input or the bank advances.
  const currentReport =
    !refreshing &&
    report?.inputs === inputs &&
    report.activeId === active.id &&
    (report.preview?.calibration ?? report.calibration)?.bankRevisionId ===
      (referenceId || bank.latestRevisionId)
      ? report
      : null;
  const openDraft = (next: EvaluatorDraft | null) => {
    setDraft(next);
    setEdits(null);
    setReport(null);
    setError(null);
  };
  const activate = async (revision: EvaluatorRevision) => {
    setPending("activate");
    setReport(null);
    setError(null);
    try {
      await command("evaluators.activate", {
        bankId,
        evaluatorRevisionId: revision.id,
      });
      setActivated(revision);
    } catch (cause) {
      setError(cause);
    } finally {
      refresh();
      setPending("");
    }
  };
  const mutate = async (
    action: "preview" | "calibrate" | "save" | "publish",
  ) => {
    setPending(action);
    setError(null);
    setReport(null);
    try {
      const saved = await command("evaluators.draft", {
        bankId,
        draftId: draft?.id,
        expectedVersion: draft ? (draft.version ?? 0) : undefined,
        name,
        settings: evaluatorSettingsSchema.parse({
          ...settings,
          orderBy: parseOrderingKeys(orderingKeys, settings.orderBy),
          questionOverrides: parseExactJson(overrides),
          columnAliases: columnAliases.trim()
            ? parseExactJson(columnAliases)
            : {},
          columnRules: parseExactJson(columnRules),
          topK: topK.trim() ? parseExactJson(topK) : undefined,
          calibrationExamples: parseExactJson(cases),
        }),
      });
      setDraft(saved);
      setEdits((current) => current ?? { inputs, base: active.number });
      const savedVersion = {
        draftId: saved.id,
        expectedVersion: saved.version,
      };
      const reference = {
        ...savedVersion,
        bankRevisionId: referenceId || undefined,
      };
      if (action === "preview")
        setReport({
          inputs,
          activeId: active.id,
          preview: await command("evaluators.preview", {
            ...reference,
            runIds,
          }),
        });
      if (action === "calibrate")
        setReport({
          inputs,
          activeId: active.id,
          calibration: await command("evaluators.calibrate", reference),
        });
      if (action === "publish") {
        const published = await command("evaluators.publish", {
          ...savedVersion,
          activate: true,
        });
        setActivated(published);
        setDraft(null);
        setEdits((current) =>
          current && current.inputs !== inputs
            ? { ...current, base: published.number }
            : null,
        );
      }
    } catch (cause) {
      setError(cause);
    } finally {
      refresh();
      setPending("");
    }
  };
  return (
    <div className="panel-body stack">
      <div className="section-intro">
        <Icon name="shield" />
        <div>
          <h3>Deterministic grading</h3>
          <p>
            Each run freezes its evaluator. Optional judge assessments and human
            reviews remain separate.
          </p>
        </div>
      </div>
      <SectionIntro
        title="Deterministic grading"
        description="Define the rules that compare agent answers with the expected answers in this bank."
        details="Use numeric tolerances, text rules, and table policies to accept valid equivalents. Preview changes against saved answers before publishing. These rules do not make model calls; optional judges remain separate."
      />
      <ErrorNotice error={error} />
      <div className="notice">
        Active: <strong>{active.name}</strong>
        {` · revision ${active.number}`}
      </div>
      {activated && <p role="status">Refreshing active evaluator...</p>}
      {stale && (
        <div role="status" className="notice">
          Your unsaved edits are based on revision {edits.base}. Publishing will
          replace the active settings.
          <button
            className="text-button"
            disabled={busy}
            onClick={() => openDraft(null)}
          >
            Discard edits and load active settings
          </button>
        </div>
      )}
      {(drafts.length > 0 || draft) && (
        <Field label="Saved evaluator draft">
          <select
            aria-label="Saved evaluator draft"
            disabled={busy}
            value={draft?.id ?? ""}
            onChange={(event) =>
              openDraft(
                drafts.find((item) => item.id === event.target.value) ?? null,
              )
            }
          >
            <option value="">
              {stale
                ? `Edits from revision ${edits.base}`
                : "New draft from active evaluator"}
            </option>
            {draft && !drafts.some((item) => item.id === draft.id) && (
              <option value={draft.id}>{draft.name}</option>
            )}
            {drafts.map((item) => (
              <option key={item.id} value={item.id}>
                {item.name} · {date(item.updatedAt)}
              </option>
            ))}
          </select>
        </Field>
      )}
      <ReferencePolicyWarning
        questions={
          workspace.revisions.find(
            (revision) =>
              revision.id === (referenceId || bank.latestRevisionId),
          )?.questions ?? []
        }
      />
      <div className="form-grid">
        <Field label="Revision name">
          <input
            aria-label="Evaluator revision name"
            value={name}
            onChange={(event) =>
              setInputs({ ...inputs, name: event.target.value })
            }
          />
        </Field>
        <Field
          label="Comparison mode"
          help="Auto chooses numeric, text, or JSON comparison from the expected value. Custom code runs in an isolated evaluator."
        >
          <select
            aria-label="Comparison mode"
            value={settings.mode}
            onChange={(event) =>
              setSettings({
                ...settings,
                mode: event.target.value as EvaluatorSettings["mode"],
              })
            }
          >
            {["auto", "exact", "text", "numeric", "json", "custom"].map(
              (mode) => (
                <option key={mode}>{mode}</option>
              ),
            )}
          </select>
        </Field>
      </div>
      <details className="disclosure">
        <summary>Number precision and text matching</summary>
        <div className="stack">
          <div className="form-grid">
            <Field label="Absolute tolerance">
              <input
                aria-label="Absolute tolerance"
                type="number"
                min="0"
                step="any"
                value={settings.absoluteTolerance}
                onChange={(event) =>
                  setSettings({
                    ...settings,
                    absoluteTolerance: Number(event.target.value),
                  })
                }
              />
            </Field>
            <Field label="Relative tolerance">
              <input
                aria-label="Relative tolerance"
                type="number"
                min="0"
                step="any"
                value={settings.relativeTolerance}
                onChange={(event) =>
                  setSettings({
                    ...settings,
                    relativeTolerance: Number(event.target.value),
                  })
                }
              />
            </Field>
          </div>
          <div className="check-grid">
            {(
              [
                "caseSensitive",
                "trimWhitespace",
                "collapseWhitespace",
                "arrayOrderMatters",
              ] as const
            ).map((key) => (
              <label key={key} className="check-row">
                <input
                  type="checkbox"
                  checked={settings[key]}
                  onChange={(event) =>
                    setSettings({ ...settings, [key]: event.target.checked })
                  }
                />
                {
                  {
                    caseSensitive: "Case sensitive",
                    trimWhitespace: "Trim outer whitespace",
                    collapseWhitespace: "Normalize whitespace",
                    arrayOrderMatters: "Preserve array order",
                  }[key]
                }
              </label>
            ))}
          </div>
        </div>
      </details>
      <Field
        label="Required evidence"
        help="Custom evaluators receive only the answer and reference. They cannot inspect internal activity. Choose Answer evidence for an external run."
      >
        <select
          aria-label="Evaluator required evidence"
          value={
            settings.evidenceRequirement ??
            (settings.mode === "custom" ? "unspecified" : "answer")
          }
          onChange={(event) =>
            setSettings({
              ...settings,
              evidenceRequirement: event.target.value as
                "answer" | "internal-activity" | "unspecified",
            })
          }
        >
          <option value="answer">Answer evidence</option>
          <option value="internal-activity">Internal agent activity</option>
          <option value="unspecified">Not declared</option>
        </select>
      </Field>
      {settings.mode === "custom" && (
        <Field
          label="Custom evaluator code"
          help="Code receives input.expected and input.answer. Return {verdict: boolean, explanation?: string, details?: JSON}. The isolated interpreter has no filesystem or network access, with a 100 ms time limit and 16 MB memory limit."
        >
          <textarea
            aria-label="Custom evaluator code"
            className="code-input"
            rows={9}
            value={settings.code ?? ""}
            onChange={(event) =>
              setSettings({ ...settings, code: event.target.value })
            }
            placeholder={
              "return {verdict: input.answer === input.expected, explanation: 'Exact match'};"
            }
          />
        </Field>
      )}
      <details className="disclosure">
        <summary>Advanced table and question rules</summary>
        <div className="stack">
          <EvaluatorPolicy settings={settings} onChange={setSettings} />
          <Field
            label="Column aliases"
            help='Map expected column names to reviewed alternatives for all questions, such as {"sales":["total"]}. Leave blank to remove bank-wide aliases. A question override can supply its own mapping.'
          >
            <textarea
              aria-label="Column aliases"
              className="code-input"
              rows={4}
              value={columnAliases}
              onChange={(event) =>
                setInputs({ ...inputs, columnAliases: event.target.value })
              }
            />
          </Field>
          <Field
            label="Column comparison rules"
            help='JSON keyed by canonical column name. For example: {"amount":{"decimalPlaces":2},"created":{"dateComparison":"calendar_date"}}. Keep identifiers and counts exact.'
          >
            <textarea
              aria-label="Column comparison rules"
              className="code-input"
              rows={5}
              value={columnRules}
              onChange={(event) =>
                setInputs({ ...inputs, columnRules: event.target.value })
              }
            />
          </Field>
          <Field
            label="Top-k ranking policy"
            help='Optional JSON: {"count":10,"orderBy":[{"column":"total","direction":"desc"}],"referenceComplete":true}. The reference must contain the complete candidate pool, including boundary ties. Matching scores alone cannot validate unknown candidates.'
          >
            <textarea
              aria-label="Top-k ranking policy"
              className="code-input"
              rows={4}
              value={topK}
              onChange={(event) =>
                setInputs({ ...inputs, topK: event.target.value })
              }
              placeholder="Leave blank for complete-result comparison"
            />
          </Field>
          <Field
            label="Table ordering"
            help="Expected uses the order declared in each typed expected answer. Ordered enforces row positions, allowing ties for the specified ordering keys. Unordered preserves duplicate rows without requiring their positions."
          >
            <select
              aria-label="Table ordering"
              value={settings.tableOrder}
              onChange={(event) =>
                setSettings({
                  ...settings,
                  tableOrder: event.target
                    .value as EvaluatorSettings["tableOrder"],
                })
              }
            >
              <option value="expected">
                Use the expected answer's ordering
              </option>
              <option value="ordered">Require ordered rows</option>
              <option value="unordered">Compare unordered rows</option>
            </select>
          </Field>
          <Field
            label="Ordering keys"
            help='Separate names with commas. For names containing commas or surrounding spaces, enter a JSON array such as ["sales, net", "region"].'
          >
            <input
              aria-label="Ordering keys"
              value={orderingKeys}
              onChange={(event) =>
                setInputs({ ...inputs, orderingKeys: event.target.value })
              }
              placeholder="Column names separated by commas"
            />
          </Field>
          <label className="check-row">
            <input
              type="checkbox"
              checked={settings.allowColumnPermutation}
              onChange={(event) =>
                setSettings({
                  ...settings,
                  allowColumnPermutation: event.target.checked,
                })
              }
            />
            Allow columns in a different order
          </label>
          <Field
            label="Question-specific overrides"
            help='A JSON object keyed by question ID. Each entry overrides only that question&apos;s settings. For rounding: {"q1":{"absoluteTolerance":0.005}}. For reviewed column names: {"q1":{"columnAliases":{"billing_country":["country"]}}}. Aliases preserve value, row, and ordering checks. Preview saved answers before publishing.'
          >
            <textarea
              aria-label="Question-specific evaluator overrides"
              className="code-input"
              rows={7}
              value={overrides}
              onChange={(event) =>
                setInputs({ ...inputs, overrides: event.target.value })
              }
            />
          </Field>
        </div>
      </details>
      <details className="disclosure">
        <summary>Evaluator calibration cases</summary>
        <Field
          label="Known verdict examples"
          help='JSON array: [{"id":"rounded-value","questionId":"q1","answer":12.34,"expectedStatus":"correct","note":"Accepted currency precision"}]. Include acceptable variants and nearby wrong answers. These cases test the evaluator without calling a target agent.'
        >
          <textarea
            aria-label="Evaluator calibration cases"
            className="code-input"
            rows={7}
            value={cases}
            onChange={(event) =>
              setInputs({ ...inputs, cases: event.target.value })
            }
          />
        </Field>
      </details>
      <div className="divider" />
      <div className="row">
        <h3>Preview against saved answers</h3>
        <Help label="Evaluator preview">
          Preview evaluates saved answers with this draft. It does not publish
          the draft or change historical scores.
        </Help>
      </div>
      <ReferenceSelector
        revisions={workspace.revisions}
        value={referenceId}
        onChange={(referenceId) => setInputs({ ...inputs, referenceId })}
      />
      <p className="subtle">
        Calibration uses the selected revision, or the latest bank revision when
        no correction is selected. Publication always checks calibration against
        the latest bank revision.
      </p>
      <ErrorNotice error={page.error} />
      {(totalRuns > 100 || offset > 0) && (
        <div className="actions">
          <button
            className="button secondary"
            disabled={!offset}
            onClick={() => setOffset(offset - 100)}
          >
            Newer runs
          </button>
          <span>
            Workspace runs {offset + 1} - {Math.min(offset + 100, totalRuns)} of{" "}
            {totalRuns} · {runIds.length} of 100 selected
          </span>
          <button
            className="button secondary"
            disabled={offset + 100 >= totalRuns}
            onClick={() => setOffset(offset + 100)}
          >
            Older runs
          </button>
        </div>
      )}
      {runs?.length ? (
        <div className="selection-list">
          {runs.map((run) => (
            <label key={run.id} className="check-row">
              <input
                type="checkbox"
                checked={runIds.includes(run.id)}
                disabled={runIds.length >= 100 && !runIds.includes(run.id)}
                onChange={(event) =>
                  setInputs({
                    ...inputs,
                    runIds: event.target.checked
                      ? [...runIds, run.id]
                      : runIds.filter((id) => id !== run.id),
                  })
                }
              />
              <span>
                {run.name}
                <small>
                  {run.bankName} · {date(run.createdAt)}
                </small>
              </span>
            </label>
          ))}
        </div>
      ) : (
        <p className="subtle">
          {page.error
            ? "Unable to load saved runs."
            : !runs
              ? "Loading runs..."
              : totalRuns > 100
                ? "No runs for this bank on this page."
                : "Run a bank to create saved answers for evaluator preview."}
        </p>
      )}
      <div className="actions">
        <button
          className="button secondary"
          disabled={busy}
          onClick={() => {
            void mutate("calibrate");
          }}
        >
          {pending === "calibrate" ? "Checking cases..." : "Check calibration"}
        </button>
        <button
          className="button secondary"
          disabled={busy}
          onClick={() => {
            void mutate("save");
          }}
        >
          {pending === "save" ? "Saving..." : "Save draft"}
        </button>
        <button
          className="button secondary"
          disabled={busy || !runIds.length}
          onClick={() => {
            void mutate("preview");
          }}
        >
          {pending === "preview" ? "Evaluating..." : "Preview changes"}
        </button>
        <button
          className="button primary"
          disabled={busy}
          onClick={() => {
            void mutate("publish");
          }}
        >
          {pending === "publish" ? "Publishing..." : "Publish and activate"}
        </button>
      </div>
      {currentReport?.preview && (
        <EvaluatorPreview preview={currentReport.preview} />
      )}
      {currentReport?.calibration && (
        <CalibrationResults report={currentReport.calibration} />
      )}
      <details className="disclosure">
        <summary>Published evaluator revisions ({revisions.length})</summary>
        {revisions.map((revision) => (
          <div className="history-row" key={revision.id}>
            <div>
              <strong>{revision.name}</strong>
              <p>
                Revision {revision.number} · {revision.settings.mode} ·{" "}
                {date(revision.createdAt)}
              </p>
            </div>
            {revision.id === active.id ? (
              <span className="tag lime">Active</span>
            ) : (
              <button
                className="button secondary"
                disabled={busy}
                onClick={() => {
                  void activate(revision);
                }}
              >
                Activate
              </button>
            )}
          </div>
        ))}
      </details>
    </div>
  );
}
