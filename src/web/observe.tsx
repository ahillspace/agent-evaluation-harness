import { countRepetitions } from "../contracts/run-metrics.js";
import { useEffect, useState } from "react";
import type {
  AssessmentPass,
  CommandResultMap,
  Control,
  WorkspaceView,
} from "../contracts.js";
import { command, useResource } from "./api.js";
import { submitAssessment } from "./assessment-submission.js";
import { useObservation } from "./observation-stream.js";
import {
  AssessmentScore,
  AssessmentScores,
  AssessmentSelector,
  assessmentLabels,
} from "./assessment-controls.js";
import { AssessmentDialog } from "./assessment-dialog.js";
import { ReviewDialog, unansweredReviewResultIds } from "./human-review.js";
import { RunQuestions } from "./observation-questions.js";
import { RunMetricsHeadline, RunMetricsSummary } from "./run-performance.js";
import { RunConfiguration } from "./run-configuration.js";
import { ResearchPanel } from "./research-observation.js";
import { RetryFailures } from "./retry-failures.js";
import {
  ControlButtons,
  DownloadButton,
  ErrorNotice,
  Help,
  JsonView,
  Modal,
  PageHeading,
  Status,
  Tabs,
  date,
} from "./ui.js";

export { matchesQuestionFilter } from "./observation-questions.js";
export function Observe({
  runId,
  initialAttemptId,
  refreshWorkspace,
  workspace,
  initialResultId,
  initialAssessmentId,
}: {
  runId: string;
  initialAttemptId?: string;
  refreshWorkspace: () => void;
  workspace?: WorkspaceView;
  initialResultId?: string;
  initialAssessmentId?: string;
}) {
  const resource = useObservation("runs.get", { runId, includeEvents: false });
  const [section, setSection] = useState("questions");
  const [selectedId, setSelectedId] = useState(initialAssessmentId ?? "");
  const [selection, setSelection] = useState({
    result: initialResultId ?? "",
    attempt: initialAttemptId ?? "",
  });
  useEffect(() => {
    const [path, search] = window.location.hash.split("?");
    if (path !== `#/observe/${runId}`) return;
    const params = new URLSearchParams(search);
    for (const [key, value] of Object.entries({
      ...selection,
      score: selectedId,
    })) {
      if (value) params.set(key, value);
      else params.delete(key);
    }
    window.history.replaceState(
      window.history.state,
      "",
      params.size ? `${path}?${params}` : path,
    );
  }, [runId, selection, selectedId]);
  const [assessing, setAssessing] = useState(false);
  const [review, setReview] = useState<{
    passId: string;
    parent?: CommandResultMap["runs.assessment"];
    resultId?: string;
    unansweredOnly?: boolean;
  } | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  const [exported, setExported] = useState<AssessmentPass | null>(null);
  const [error, setError] = useState<unknown>(null);
  const view = resource.data;
  const listed = view?.assessmentPasses ?? [];
  const requestedId =
    review?.passId ?? (selectedId || view?.selectedAssessmentPassId);
  const currentPass = requestedId
    ? listed.find((item) => item.id === requestedId)
    : listed[0];
  // Findings can link to a snapshot that is deliberately absent from the score list.
  const linkedId = !currentPass && view ? requestedId : undefined;
  const passDetail = useResource(
    "runs.assessment",
    { runId, passId: currentPass?.id ?? linkedId ?? "" },
    undefined,
    !!linkedId ||
      (!!currentPass &&
        currentPass.status !== "running" &&
        (section === "questions" || !!review)),
    currentPass?.status === "interrupted"
      ? view?.run.updatedAt
      : currentPass?.status,
  );
  // Keep the reviewed evidence and draft mounted through Resume and later polls.
  const detail = passDetail.data;
  useEffect(() => {
    if (review && !review.parent && detail && detail.status !== "running")
      setReview({ ...review, parent: detail });
  }, [review, detail]);
  if (!view)
    return (
      <>
        <ErrorNotice error={resource.error} />
        <div className="loading">Opening recorded observation...</div>
      </>
    );
  const { run } = view;
  const controllingSession =
    view.controllingJob?.kind === "research"
      ? view.controllingJob.id
      : run.researchSessionId;
  const passes =
    linkedId && passDetail.data ? [...listed, passDetail.data] : listed;
  const pass = passDetail.data ?? currentPass;
  const linkedScoreStatus =
    linkedId && !pass
      ? passDetail.error
        ? "Unavailable"
        : "Loading"
      : undefined;
  const rejectedLink =
    linkedScoreStatus &&
    passDetail.error &&
    "code" in passDetail.error &&
    (passDetail.error.code === "not_found" ||
      passDetail.error.code === "invalid_input");
  const openReview = (resultId?: string, unansweredOnly = false) => {
    if (pass && pass.status !== "running")
      setReview({ passId: pass.id, resultId, unansweredOnly });
  };
  const refresh = () => {
    resource.refresh();
    refreshWorkspace();
  };
  const select = (id: string) => {
    setSelectedId(id);
    refresh();
  };
  const saved = (id: string, dismissed = false) => {
    if (dismissed) return refresh();
    setAssessing(false);
    setReview(null);
    select(id);
  };
  const control = async (action: string) => {
    setPending(action);
    setError(null);
    try {
      const uncertain = view.resumeRequiresAcknowledgment;
      const acknowledgeDuplicateWork =
        action === "resume" && uncertain
          ? window.confirm(
              "The external agent might still be running. Resume can create duplicate remote work. Continue?",
            )
          : false;
      if (action === "resume" && uncertain && !acknowledgeDuplicateWork) return;
      await command("runs.control", {
        runId,
        action: action as Control,
        acknowledgeDuplicateWork,
      });
      refresh();
    } catch (cause) {
      setError(cause);
    } finally {
      setPending(null);
    }
  };
  const repetitions = countRepetitions(view.results);
  const canAssess = view.progress.completed > 0;
  const parent = passes.find((item) => item.id === pass?.parentPassId);
  return (
    <div className="observation-page">
      <PageHeading
        title={run.name}
        description={`${run.manifest.bank.name} · ${repetitions} repetition${repetitions === 1 ? "" : "s"} · ${date(run.createdAt)}`}
      >
        <Status value={run.status} />
        {!controllingSession && (
          <ControlButtons
            actions={view.allowedActions}
            pending={pending}
            onAction={(action) => {
              void control(action);
            }}
          />
        )}
        {controllingSession &&
          section !== "research" &&
          !!view.controllingJob?.allowedActions.length && (
            <button
              className="button secondary"
              onClick={() => setSection("research")}
            >
              Research controls
            </button>
          )}
      </PageHeading>
      <ErrorNotice error={error ?? resource.error} />
      <ErrorNotice error={passDetail.error} />
      {rejectedLink ? (
        <button className="button secondary" onClick={() => setSelectedId("")}>
          Open saved score
        </button>
      ) : (
        passDetail.error && (
          <button className="text-button" onClick={passDetail.refresh}>
            Retry score details
          </button>
        )
      )}
      {(run.cleanupPending ||
        ["halting", "halted", "paused", "failed"].includes(run.status)) && (
        <ErrorNotice error={run.error} />
      )}
      {run.retryOf && (
        <p className="notice">
          This run retries {view.results.length} failed result
          {view.results.length === 1 ? "" : "s"} from{" "}
          <a href={`#/observe/${run.retryOf.runId}`}>the original run</a>.
        </p>
      )}
      <section
        className="observation-totals"
        aria-label="Run progress and totals"
      >
        <div className="run-progress-line">
          <strong>
            {view.progress.completed} / {view.progress.total} answered
          </strong>
          <span>
            {view.progress.failed} execution failure
            {view.progress.failed === 1 ? "" : "s"}
          </span>
          <span>
            {view.progress.total -
              view.progress.completed -
              view.progress.failed}{" "}
            unfinished
          </span>
          <RetryFailures view={view} workspaceId={workspace?.workspaceId} />
        </div>
        <RunMetricsHeadline
          metrics={view.metrics}
          score={pass ?? linkedScoreStatus}
        />
      </section>
      <AssessmentScores passes={passes} selectedId={pass?.id} />
      <div className="run-score-toolbar">
        <div>
          <span className="field-label">Saved score</span>
          {linkedScoreStatus ? (
            <p role="status">
              {linkedScoreStatus === "Unavailable"
                ? "Linked score unavailable"
                : "Opening linked score..."}
            </p>
          ) : (
            <AssessmentSelector
              runId={runId}
              passes={passes}
              selectedId={pass?.id}
              onSaved={select}
            />
          )}
        </div>
        <div className="actions">
          <div className="actions">
            <button
              className="button secondary"
              disabled={!canAssess}
              title={
                !canAssess
                  ? "Record at least one completed answer first."
                  : undefined
              }
              onClick={() => setAssessing(true)}
            >
              Score saved answers
            </button>
            <Help label="Score saved answers">
              Create a new named score from saved answers without running the
              agent again. Choose answer rules or a model judge. Earlier scores
              remain available.
            </Help>
          </div>
          <div className="actions">
            <button
              className="button secondary"
              disabled={!pass || pass.status === "running"}
              title={
                !pass
                  ? "Wait for the first saved score."
                  : pass.status === "running"
                    ? "Wait for this assessment to finish."
                    : undefined
              }
              onClick={() => openReview()}
            >
              Review judgments
            </button>
            <Help label="Review judgments">
              Check individual judgments, add notes, or correct a verdict. Save
              your changes as a separate human review; the original score stays
              available.
            </Help>
          </div>
          {view.results.some((result) => result.status === "failed") &&
            passDetail.data &&
            unansweredReviewResultIds(view, passDetail.data).length > 0 && (
              <button
                className="button secondary"
                disabled={!pass || pass.status === "running"}
                onClick={() => openReview(undefined, true)}
              >
                Mark unanswered incorrect
              </button>
            )}
        </div>
      </div>
      {!canAssess && (
        <p className="subtle">
          Scoring becomes available after an answer is recorded.
        </p>
      )}
      <Tabs
        label="Run sections"
        value={section}
        onChange={setSection}
        panelClassName="run-section"
        items={[
          { value: "questions", label: "Questions" },
          { value: "summary", label: "Summary" },
          ...(controllingSession
            ? [{ value: "research", label: "Research" }]
            : []),
          { value: "configuration", label: "Configuration" },
        ]}
      >
        {section === "summary" && (
          <div className="stack">
            <section className="panel">
              <div className="panel-heading">
                <div>
                  <h2>{pass?.name ?? "Assessment pending"}</h2>
                  <p>
                    {pass
                      ? assessmentLabels[pass.source]
                      : "The first score appears as answers are recorded."}
                  </p>
                </div>
                <div className="actions">
                  {pass && (
                    <button
                      className="button secondary"
                      onClick={() => {
                        void command("runs.export-assessment", {
                          runId,
                          passId: pass.id,
                        })
                          .then(setExported)
                          .catch(setError);
                      }}
                    >
                      Export score
                    </button>
                  )}
                </div>
              </div>
              <div className="panel-body score-overview">
                <AssessmentScore pass={pass} detailed />
              </div>
              {pass?.parentPassId && (
                <div className="panel-body review-comparison">
                  <span>Based on {parent?.name ?? "a saved assessment"}</span>
                  {parent && (
                    <>
                      <span>
                        Before: {parent.coverage.correct} /{" "}
                        {parent.coverage.judged} correct
                      </span>
                      <span>
                        After: {pass.coverage.correct} / {pass.coverage.judged}{" "}
                        correct
                      </span>
                    </>
                  )}
                  <span>
                    {pass.coverage.reviewed} reviewed ·{" "}
                    {pass.coverage.overridden} changed
                  </span>
                </div>
              )}
              {pass &&
                (pass.coverage.errors > 0 || pass.coverage.unjudged > 0) &&
                pass.source !== "human" &&
                pass.status !== "running" && (
                  <div className="panel-body">
                    <button
                      className="button secondary"
                      disabled={!!pending || !(pass.retryableJudgments ?? 0)}
                      title={pass.retryUnavailableReason}
                      onClick={() => {
                        setPending("retry-assessment");
                        setError(null);
                        void submitAssessment(
                          workspace?.workspaceId,
                          "runs.retry-assessment",
                          { runId, passId: pass.id },
                        )
                          .then(({ id }) => {
                            setSelectedId((current) =>
                              current === selectedId ? id : current,
                            );
                            refresh();
                          })
                          .catch(setError)
                          .finally(() => setPending(null));
                      }}
                    >
                      {pending === "retry-assessment"
                        ? "Assessing missing judgments..."
                        : "Retry missing scores"}
                    </button>
                    <p className="subtle">
                      {pass.retryUnavailableReason ??
                        "Creates another saved score. Successful judgments carry forward; recorded answers are assessed again only where a judgment is missing."}
                    </p>
                  </div>
                )}
            </section>
            <RunMetricsSummary metrics={view.metrics} />
          </div>
        )}
        {section === "questions" && (
          <RunQuestions
            view={view}
            pass={pass}
            selectedResultId={selection.result}
            selectedAttemptId={selection.attempt}
            onSelectResult={(result, attempt = "") =>
              setSelection({ result, attempt })
            }
            onReview={openReview}
          />
        )}
        {section === "research" && controllingSession && (
          <ResearchPanel sessionId={controllingSession} selectedRunId={runId} />
        )}
        {section === "configuration" && <RunConfiguration view={view} />}
      </Tabs>
      {assessing && (
        <AssessmentDialog
          view={view}
          workspace={workspace}
          onClose={() => setAssessing(false)}
          onSaved={saved}
        />
      )}
      {review?.parent && (
        <ReviewDialog
          view={view}
          pass={review.parent}
          resumed={pass?.status === "running"}
          onLoadLatest={
            detail &&
            detail.status !== "running" &&
            detail.reviewVersion !== review.parent.reviewVersion
              ? () => setReview({ ...review, parent: detail })
              : undefined
          }
          resultId={review.resultId}
          unansweredOnly={review.unansweredOnly}
          onClose={() => setReview(null)}
          onSaved={saved}
        />
      )}
      {review && pass && !review.parent && (
        <Modal title="Review judgments" onClose={() => setReview(null)}>
          <ErrorNotice error={passDetail.error} />
          {pass.status === "running" ? (
            <p>
              This assessment has resumed. Wait for it to finish before
              reviewing.
            </p>
          ) : (
            <p>Loading the saved assessment and reference...</p>
          )}
        </Modal>
      )}
      {exported !== null && (
        <Modal title="Export saved score" onClose={() => setExported(null)}>
          <p>{exported.name}</p>
          <DownloadButton
            filename={`${exported.runId}-${exported.id}.json`}
            value={exported}
          >
            Download score JSON
          </DownloadButton>
          <JsonView value={exported} />
        </Modal>
      )}
    </div>
  );
}
