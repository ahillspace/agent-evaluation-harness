import { canonical } from "../contracts/canonical.js";
import { useSetupCopyLink } from "./setup-source.js";
import { savedTarget, targetLabel } from "../contracts/targets.js";
import { suggestedName } from "./drafts.js";
import { useState } from "react";
import {
  maxComparisonRuns,
  runStatuses,
  type RunComparison,
  type RunSummary,
  type WorkspaceView,
} from "../contracts.js";
import { command, useResource } from "./api.js";
import { JudgeSavedAnswers } from "./judge-saved.js";
import { RunOutcomes } from "./run-outcomes.js";
import {
  AssessmentScore,
  AssessmentSelector,
  selectedAssessment,
} from "./assessment-controls.js";
import {
  DownloadButton,
  Empty,
  ErrorNotice,
  Field,
  Icon,
  JsonView,
  Modal,
  PageHeading,
  Status,
  date,
} from "./ui.js";

function displayedPassId(run: RunSummary) {
  return (
    selectedAssessment(run.assessmentPasses ?? [], run.selectedAssessmentPassId)
      ?.id ?? null
  );
}

export function Results({
  workspace,
  refresh,
}: {
  workspace: WorkspaceView;
  refresh: () => void;
}) {
  const copyLink = useSetupCopyLink();
  const [offset, setOffset] = useState(0);
  const [judgingRunId, setJudgingRunId] = useState<string | null>(null);
  const [scoreRevision, setScoreRevision] = useState(0);
  const page = useResource("runs.list", { limit: 100, offset }, 5000, true, {
    refreshOn: String(scoreRevision),
  });
  const refreshScores = () => {
    // Keep rows mounted for keyboard focus, but only compare confirmed scores.
    setScoreRevision((revision) => revision + 1);
    refresh();
  };
  const [selectionSaves, setSelectionSaves] = useState(0);
  const [checked, setChecked] = useState<Record<string, string | null>>({}),
    [query, setQuery] = useState(""),
    [status, setStatus] = useState("");
  const [error, setError] = useState<unknown>(null),
    [comparison, setComparison] = useState<RunComparison | null>(null),
    [exported, setExported] = useState<{ id: string; value: unknown } | null>(
      null,
    ),
    [saving, setSaving] = useState<{ id: string; name: string } | null>(null),
    [pending, setPending] = useState(false);
  const initialRuns =
    offset === 0 && scoreRevision === 0 ? workspace.runs : undefined;
  const currentRuns = page.error ? undefined : (page.data?.runs ?? initialRuns);
  const scoresReady = !!page.data && !page.stale && !page.error;
  // Remember off-page choices, but always compare the scores currently shown.
  const selected = Object.keys(checked);
  const expectedPassIds = { ...checked };
  for (const run of currentRuns ?? []) {
    if (Object.hasOwn(checked, run.id))
      expectedPassIds[run.id] = displayedPassId(run);
  }
  const changePage = (nextOffset: number) => {
    setChecked(expectedPassIds);
    setOffset(nextOffset);
  };
  const comparisonIsCurrent =
    scoresReady &&
    comparison?.rows.length === selected.length &&
    comparison.rows.every(
      (row) => row.assessmentPass?.id === expectedPassIds[row.runId],
    );
  const runs = (currentRuns ?? []).filter(
    (run) =>
      `${run.name} ${run.bankName} ${run.target ? targetLabel(run.target) : run.model}`
        .toLowerCase()
        .includes(query.toLowerCase()) &&
      (!status || run.status === status),
  );
  return (
    <>
      <PageHeading
        title="Results"
        description="Review evidence, compare runs, and reuse configurations."
      />
      <ErrorNotice error={error} />
      {judgingRunId && (
        <JudgeSavedAnswers
          runId={judgingRunId}
          workspace={workspace}
          onClose={() => setJudgingRunId(null)}
          onSaved={refreshScores}
        />
      )}
      {workspace.runs.length ? (
        <section className="panel">
          <div className="results-toolbar">
            <input
              aria-label="Search runs"
              placeholder="Filter this page by run, bank, or agent"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
            <select
              aria-label="Filter run status"
              value={status}
              onChange={(event) => setStatus(event.target.value)}
            >
              <option value="">All statuses</option>
              {runStatuses.map((value) => (
                <option key={value}>{value}</option>
              ))}
            </select>
            <button
              className="button secondary"
              disabled={
                !scoresReady ||
                selected.length < 2 ||
                pending ||
                selectionSaves > 0
              }
              onClick={() => {
                setPending(true);
                setError(null);
                void command("runs.compare", {
                  runIds: selected,
                  expectedPassIds,
                })
                  .then(setComparison)
                  .catch((cause) => {
                    setError(cause);
                    refreshScores();
                  })
                  .finally(() => setPending(false));
              }}
            >
              {pending
                ? "Comparing..."
                : `Compare${selected.length ? ` (${selected.length})` : ""}`}
            </button>
          </div>
          {selected.length >= maxComparisonRuns && (
            <p className="panel-body subtle" role="status">
              You can compare up to {maxComparisonRuns} runs. Deselect a run to
              choose another.
            </p>
          )}
          <div className="table-scroll">
            <table className="results-table">
              <thead>
                <tr>
                  <th>
                    <span className="sr-only">Select</span>
                  </th>
                  <th>Run</th>
                  <th>Agent</th>
                  <th>Status</th>
                  <th>Answers</th>
                  <th>Saved score</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody aria-busy={!scoresReady && !page.error}>
                {runs.map((run) => (
                  <tr key={run.id}>
                    <td>
                      <ComparisonCheckbox
                        run={run}
                        count={selected.length}
                        pending={pending}
                        expectedPassIds={expectedPassIds}
                        setChecked={setChecked}
                      />
                    </td>
                    <td>
                      <a
                        className="run-link"
                        href={`#/observe/${run.id}${run.researchSessionId ? `?session=${run.researchSessionId}` : ""}`}
                      >
                        {run.name}
                      </a>
                      <small>
                        {run.bankName} · {date(run.createdAt)}
                      </small>
                    </td>
                    <td>
                      <span>
                        {run.target ? targetLabel(run.target) : run.model}
                      </span>
                      <small>
                        {run.target?.kind === "external"
                          ? "External agent"
                          : run.harness}
                      </small>
                    </td>
                    <td>
                      <Status value={run.status} />
                    </td>
                    <td className="mono">
                      <RunOutcomes {...run} />
                    </td>
                    <td className="mono">
                      <AssessmentSelector
                        runId={run.id}
                        passes={run.assessmentPasses ?? []}
                        selectedId={run.selectedAssessmentPassId}
                        label={`Saved score for ${run.name}`}
                        disabled={pending || !scoresReady}
                        onSavingChange={(active) =>
                          setSelectionSaves(
                            (count) => count + (active ? 1 : -1),
                          )
                        }
                        onSaved={refreshScores}
                      />
                      <AssessmentScore
                        pass={selectedAssessment(
                          run.assessmentPasses ?? [],
                          run.selectedAssessmentPassId,
                        )}
                      />
                    </td>
                    <td>
                      <div className="row-actions">
                        <a
                          href={copyLink("source", run.id)}
                          title="Reuse frozen configuration"
                        >
                          Reuse
                        </a>
                        <details className="result-actions-menu">
                          <summary aria-label={`More actions for ${run.name}`}>
                            More
                          </summary>
                          <div className="result-actions-list">
                            <button
                              disabled={!run.completed}
                              title={
                                !run.completed
                                  ? "Record at least one completed answer first."
                                  : "Create another score from recorded answers without running the agent again."
                              }
                              onClick={() => setJudgingRunId(run.id)}
                            >
                              Score saved answers
                            </button>
                            <button onClick={() => setSaving(run)}>
                              Save blueprint
                            </button>
                            <button
                              onClick={() => {
                                void command("runs.export-target", {
                                  runId: run.id,
                                })
                                  .then((value) =>
                                    setExported({ id: run.id, value }),
                                  )
                                  .catch(setError);
                              }}
                            >
                              Export JSON
                            </button>
                          </div>
                        </details>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {!currentRuns ? (
            <div className="panel-body">
              {page.error ? (
                <>
                  <ErrorNotice error={page.error} />
                  <button className="button secondary" onClick={page.refresh}>
                    Retry
                  </button>
                </>
              ) : (
                <p role="status">Loading saved runs...</p>
              )}
            </div>
          ) : (
            !runs.length && (
              <p className="panel-body subtle">No runs match these filters.</p>
            )
          )}
          <div className="pagination">
            <span>
              {offset + 1}-
              {Math.min(offset + 100, page.data?.total ?? workspace.totalRuns)}{" "}
              of {page.data?.total ?? workspace.totalRuns} saved runs
            </span>
            <div className="actions">
              <button
                className="button secondary"
                disabled={offset === 0}
                onClick={() => changePage(Math.max(0, offset - 100))}
              >
                Previous
              </button>
              <button
                className="button secondary"
                disabled={page.data?.nextOffset == null}
                onClick={() => changePage(page.data?.nextOffset ?? offset)}
              >
                Next
              </button>
            </div>
          </div>
        </section>
      ) : (
        <Empty
          title="Your evaluation evidence starts here"
          action={
            <a href="#/run" className="button primary">
              Set up a run
              <Icon name="arrow" />
            </a>
          }
        >
          Saved runs include their frozen configuration, activity, answers, and
          assessments. Every saved run supports agent JSON export.
        </Empty>
      )}
      {workspace.blueprints.length > 0 && (
        <section className="panel">
          <div className="panel-heading">
            <div>
              <h2>Saved blueprints</h2>
              <p>
                Reuse agent settings, repetition count, and evaluation limits.
              </p>
            </div>
          </div>
          <div className="panel-body">
            {workspace.blueprints.map((blueprint) => (
              <article className="history-row" key={blueprint.id}>
                <div>
                  <strong>{blueprint.name}</strong>
                  <p>{targetLabel(savedTarget(blueprint))}</p>
                </div>
                <div className="actions">
                  <a
                    className="button secondary"
                    href={copyLink("blueprint", blueprint.id)}
                  >
                    Use blueprint
                  </a>
                  <button
                    className="text-button danger"
                    onClick={() => {
                      void command("blueprints.delete", {
                        blueprintId: blueprint.id,
                      })
                        .then(refresh)
                        .catch(setError);
                    }}
                  >
                    Delete
                  </button>
                </div>
              </article>
            ))}
          </div>
        </section>
      )}
      {comparison !== null && (
        <Modal title="Compare saved runs" onClose={() => setComparison(null)}>
          {comparisonIsCurrent ? (
            <Comparison value={comparison} runs={currentRuns ?? []} />
          ) : (
            <p role="alert">
              The saved scores changed or could not be refreshed. Check the
              selected scores and compare again.
            </p>
          )}
        </Modal>
      )}
      {exported && (
        <Modal
          title="Export target configuration"
          onClose={() => setExported(null)}
        >
          <p className="subtle">
            Frozen known target settings and credential placeholders. External
            exports describe the endpoint invocation, not the remote agent
            implementation.
          </p>
          <DownloadButton
            filename={`${exported.id}-agent.json`}
            value={exported.value}
          >
            Download target JSON
          </DownloadButton>
          <JsonView value={exported.value} />
        </Modal>
      )}
      {saving && (
        <SaveBlueprint
          run={saving}
          onClose={() => setSaving(null)}
          onSaved={refresh}
        />
      )}
    </>
  );
}

function SaveBlueprint({
  run,
  onClose,
  onSaved,
}: {
  run: { id: string; name: string };
  onClose: () => void;
  onSaved: () => void;
}) {
  const [name, setName] = useState(() =>
    suggestedName(run.name, "configuration"),
  );
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<unknown>(null);
  return (
    <Modal
      title="Save reusable blueprint"
      onClose={() => {
        if (!pending) onClose();
      }}
    >
      <ErrorNotice error={error} />
      <Field label="Blueprint name">
        <input
          aria-label="Blueprint name"
          value={name}
          disabled={pending}
          onChange={(event) => setName(event.target.value)}
        />
      </Field>
      <button
        className="button primary"
        disabled={pending || !name.trim()}
        onClick={() => {
          setPending(true);
          setError(null);
          void command("blueprints.save", { name, runId: run.id })
            .then(() => {
              onClose();
              onSaved();
            })
            .catch(setError)
            .finally(() => setPending(false));
        }}
      >
        {pending ? "Saving..." : "Save blueprint"}
      </button>
    </Modal>
  );
}

export function Comparison({
  value,
  runs,
}: {
  value: RunComparison;
  runs: RunSummary[];
}) {
  // The original pass can gain judgments without changing its ID.
  const stale = value.rows.some((row) => {
    const run = runs.find((item) => item.id === row.runId);
    if (!run) return false;
    const pass = selectedAssessment(
      run.assessmentPasses ?? [],
      run.selectedAssessmentPassId,
    );
    return (
      run.status !== row.status ||
      run.completed !== row.completed ||
      run.failed !== row.failed ||
      run.total !== row.total ||
      pass?.status !== row.assessmentPass?.status ||
      pass?.judgedAccuracy !== row.assessmentPass?.judgedAccuracy ||
      canonical(pass?.coverage) !== canonical(row.assessmentPass?.coverage)
    );
  });
  if (stale)
    return (
      <p role="alert">
        Run progress or score coverage changed. Close this window and compare
        again.
      </p>
    );
  return (
    <div className="stack">
      <p className="subtle">
        This snapshot shows progress and scores when you chose Compare. Runs on
        other pages may have changed. Close this window and compare again to see
        current results.
      </p>
      <div className={`notice ${value.comparable ? "" : "error"}`}>
        {value.comparable
          ? "These runs share a compatible comparison basis."
          : "These scores are not directly comparable."}
      </div>
      {value.warnings.map((warning) => (
        <p className="warning" key={warning}>
          {warning}
        </p>
      ))}
      <div className="table-scroll">
        <table>
          <thead>
            <tr>
              <th>Run</th>
              <th>Agent</th>
              <th>Selected score</th>
              <th>Answers</th>
              <th>Repetitions</th>
            </tr>
          </thead>
          <tbody>
            {value.rows.map((row) => (
              <tr key={row.runId}>
                <td>
                  <a
                    href={`#/observe/${row.runId}${row.assessmentPass ? `?score=${encodeURIComponent(row.assessmentPass.id)}` : ""}`}
                  >
                    {row.name}
                  </a>
                  <small>{row.status}</small>
                </td>
                <td>
                  {row.target ? targetLabel(row.target) : row.model}
                  <small>
                    {row.target?.kind === "external"
                      ? "External agent"
                      : row.harness}
                  </small>
                </td>
                <td>
                  <strong>
                    {row.assessmentPass?.name ?? "No saved score"}
                  </strong>
                  <AssessmentScore pass={row.assessmentPass} />
                </td>
                <td>
                  <RunOutcomes {...row} />
                </td>
                <td>{row.repetitions}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <details className="disclosure">
        <summary>Comparison basis and record IDs</summary>
        <JsonView
          value={value.rows.map(
            ({
              runId,
              bankRevisionId,
              questionDigest,
              evaluatorRevisionId,
              scoreSetId,
              assessmentPass,
            }) => ({
              runId,
              bankRevisionId,
              questionDigest,
              evaluatorRevisionId,
              scoreSetId,
              assessmentPassId: assessmentPass?.id,
            }),
          )}
        />
      </details>
    </div>
  );
}

export function ComparisonCheckbox({
  run,
  count,
  pending,
  expectedPassIds,
  setChecked,
}: {
  run: RunSummary;
  count: number;
  pending: boolean;
  expectedPassIds: Record<string, string | null>;
  setChecked: (next: Record<string, string | null>) => void;
}) {
  const checked = Object.hasOwn(expectedPassIds, run.id);
  return (
    <input
      type="checkbox"
      aria-label={`Select ${run.name} for comparison`}
      checked={checked}
      disabled={pending || (!checked && count >= maxComparisonRuns)}
      onChange={(event) => {
        const next = { ...expectedPassIds };
        if (event.target.checked) next[run.id] = displayedPassId(run);
        else delete next[run.id];
        setChecked(next);
      }}
    />
  );
}
