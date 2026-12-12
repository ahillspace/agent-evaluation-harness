import { useMemo, useState } from "react";
import { maxReviewOverrides } from "../contracts.js";
import type {
  AssessmentPass,
  CommandResultMap,
  RunView,
} from "../contracts.js";
import { command, useResource } from "./api.js";
import { Answer } from "./answer.js";
import { AssessmentScore } from "./assessment-controls.js";
import { ErrorNotice, Field, Modal, Status } from "./ui.js";

type ReviewChange = {
  choice: "note" | "correct" | "incorrect" | "excluded";
  note: string;
};

export function unansweredReviewResultIds(view: RunView, pass: AssessmentPass) {
  const eligible = new Set(
    pass.judgments
      .filter((j) => j.status !== "excluded" && j.status !== "incorrect")
      .map((j) => j.resultId),
  );
  return view.results
    .filter((result) => result.status === "failed" && eligible.has(result.id))
    .map((result) => result.id);
}

export function ReviewDialog({
  view,
  pass,
  resumed,
  onLoadLatest,
  resultId,
  unansweredOnly = false,
  onClose,
  onSaved,
}: {
  view: RunView;
  pass: CommandResultMap["runs.assessment"];
  resumed?: boolean;
  onLoadLatest?: () => void;
  resultId?: string;
  unansweredOnly?: boolean;
  onClose: () => void;
  onSaved: (id: string) => void;
}) {
  const [eligibleIds] = useState(() =>
    unansweredOnly
      ? unansweredReviewResultIds(view, pass)
      : view.results.map((result) => result.id),
  );
  const resultIds = useMemo(
    () =>
      unansweredOnly ? eligibleIds.slice(0, maxReviewOverrides) : eligibleIds,
    [eligibleIds, unansweredOnly],
  );
  const remaining = eligibleIds.length - resultIds.length;
  const reviewResults = useMemo(() => {
    const included = new Set(resultIds);
    return view.results.filter((item) => included.has(item.id));
  }, [view.results, resultIds]);
  const [selected, setSelected] = useState(resultId ?? resultIds[0] ?? "");
  const [changes, setChanges] = useState<Record<string, ReviewChange>>(() =>
    unansweredOnly
      ? Object.fromEntries(
          resultIds.map((id) => [id, { choice: "incorrect", note: "" }]),
        )
      : {},
  );
  const [name, setName] = useState(
    unansweredOnly
      ? `Unanswered marked incorrect - ${pass.name}`
      : `Human review of ${pass.name}`,
  );
  const [reviewer, setReviewer] = useState("Local reviewer");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const change = changes[selected] ?? { choice: "note", note: "" };
  const judgment = pass.judgments.find((item) => item.resultId === selected);
  const result = view.results.find((item) => item.id === selected);
  const hasAnswer = result?.status === "completed" && !!judgment?.attemptId;
  const attemptId =
    judgment?.attemptId ??
    (result?.status === "failed" ? result.attemptIds.at(-1) : undefined);
  const attemptSummary = view.attempts.find((item) => item.id === attemptId);
  const evidence = useResource(
    "runs.attempt",
    { runId: view.run.id, attemptId: attemptId ?? "" },
    undefined,
    !!attemptId,
  );
  const attempt = evidence.data?.attempt ?? attemptSummary;
  const task = view.run.manifest.questions.find(
    (item) => item.id === result?.questionId,
  );
  const question = (
    pass.configuration.referenceBank ?? view.run.manifest.bank
  ).questions.find((item) => item.id === result?.questionId);
  const edited = Object.entries(changes).filter(
    ([, item]) => item.choice !== "note" || item.note.trim(),
  );
  const update = (patch: Partial<ReviewChange>) =>
    setChanges({ ...changes, [selected]: { ...change, ...patch } });
  const save = async () => {
    setPending(true);
    setError(null);
    try {
      const saved = await command("runs.review-assessment", {
        runId: view.run.id,
        parentPassId: pass.id,
        expectedParentVersion: pass.reviewVersion,
        name,
        reviewer,
        overrides: edited.map(([id, item]) => ({
          resultId: id,
          verdict:
            item.choice === "correct"
              ? true
              : item.choice === "incorrect"
                ? false
                : null,
          note: item.note,
          exclude: item.choice === "excluded",
        })),
      });
      onSaved(saved.id);
    } catch (cause) {
      setError(cause);
    } finally {
      setPending(false);
    }
  };
  return (
    <Modal
      title={unansweredOnly ? "Mark unanswered incorrect" : "Review judgments"}
      onClose={() => {
        if (!pending) onClose();
      }}
    >
      <p className="subtle">
        Start from {pass.name}. Change judgments or add notes. Untouched
        judgments carry forward into your named score.
      </p>
      {unansweredOnly && (
        <p className="notice">
          {resultIds.length} unanswered question
          {resultIds.length === 1 ? "" : "s"} will count as incorrect in this
          reviewed score. Excluded questions and those already marked incorrect
          stay unchanged. Original attempts and scores remain available.
          {remaining > 0 && (
            <>
              {" "}
              This batch covers the first {resultIds.length} eligible results.
              To review {remaining} more, save this score and choose Mark
              unanswered incorrect again on the new score.
            </>
          )}
        </p>
      )}
      <ErrorNotice error={error ?? evidence.error} />
      {resumed && (
        <p role="status">
          This assessment has resumed. Your edits will stay here while it runs.
        </p>
      )}
      {onLoadLatest && (
        <p className="notice">
          The original score changed. Check your edits against the new answers
          before saving.{" "}
          <button
            className="button secondary"
            disabled={pending}
            onClick={() => {
              setError(null);
              onLoadLatest();
            }}
          >
            Review updated score
          </button>
        </p>
      )}
      <fieldset className="judge-fieldset stack" disabled={pending}>
        <div className="review-basis">
          <span>Before review</span>
          <AssessmentScore pass={pass} />
        </div>
        <Field label="Review name">
          <input
            aria-label="Review name"
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
        </Field>
        <Field label="Question">
          <select
            aria-label="Review question"
            value={selected}
            onChange={(event) => setSelected(event.target.value)}
          >
            {reviewResults.map((item) => (
              <option key={item.id} value={item.id}>
                {item.questionId} · repetition {item.repetition}
                {changes[item.id] ? " · edited" : ""}
              </option>
            ))}
          </select>
        </Field>
        <div className="review-task">
          <p>{task?.text}</p>
          {task?.context && (
            <p>
              <strong>Public context</strong> {task.context}
            </p>
          )}
          {task?.evaluationGuidance && (
            <p>
              <strong>Evaluation guidance</strong> {task.evaluationGuidance}
            </p>
          )}
        </div>
        <details className="disclosure">
          <summary>Recorded answer and reference</summary>
          <h3>Recorded answer</h3>
          {evidence.data?.attempt.output ? (
            <Answer value={evidence.data.attempt.output.answer} />
          ) : (
            <p className="subtle">
              {hasAnswer
                ? "Loading saved answer..."
                : "No answer recorded in this score."}
            </p>
          )}
          <h3>Expected answer</h3>
          <Answer value={question?.expected} reference />
        </details>
        <div className="actions">
          <Status value={judgment?.status ?? "unjudged"} />
          <span className="subtle">
            {judgment?.explanation ?? "No judgment recorded."}
          </span>
        </div>
        {result?.status === "completed" && !hasAnswer && (
          <p className="notice">
            This answer was recorded after the selected score. Choose another
            score that includes the answer to mark it correct or incorrect. You
            can still add a note or exclude it here.
          </p>
        )}
        {result?.status !== "completed" && (
          <p className="notice">
            This question has no completed answer. You can mark a failed
            execution incorrect with a reason, add a note, or exclude it.
            {attempt?.error && <> {attempt.error}</>}
          </p>
        )}
        {!unansweredOnly && (
          <Field label="Review decision">
            <select
              aria-label="Review decision"
              value={change.choice}
              onChange={(event) =>
                update({ choice: event.target.value as ReviewChange["choice"] })
              }
            >
              <option value="note">Keep judgment and add a note</option>
              <option value="correct" disabled={!hasAnswer}>
                Pass
              </option>
              <option
                value="incorrect"
                disabled={!hasAnswer && result?.status !== "failed"}
              >
                Fail
              </option>
              <option value="excluded">Exclude from this score</option>
            </select>
          </Field>
        )}
        <Field
          label={
            unansweredOnly
              ? "Reason for marking unanswered questions incorrect"
              : "Reason or review note"
          }
        >
          <textarea
            aria-label={
              unansweredOnly
                ? "Reason for marking unanswered questions incorrect"
                : "Reason or review note"
            }
            rows={4}
            value={change.note}
            onChange={(event) => {
              const note = event.target.value;
              if (unansweredOnly)
                setChanges(
                  Object.fromEntries(
                    resultIds.map((id) => [id, { choice: "incorrect", note }]),
                  ),
                );
              else update({ note });
            }}
          />
        </Field>
        <Field label="Reviewer">
          <input
            aria-label="Reviewer"
            value={reviewer}
            onChange={(event) => setReviewer(event.target.value)}
          />
        </Field>
        <p className="subtle">
          {edited.length} questions reviewed. Each change records the prior
          judgment, reviewer, and reason. Excluded questions are reported
          separately.
        </p>
        <button
          className="button primary"
          disabled={
            resumed ||
            !!onLoadLatest ||
            !edited.length ||
            !name.trim() ||
            !reviewer.trim() ||
            edited.some(([, item]) => !item.note.trim())
          }
          onClick={() => {
            void save();
          }}
        >
          {pending ? "Saving review..." : "Save reviewed score"}
        </button>
      </fieldset>
    </Modal>
  );
}
