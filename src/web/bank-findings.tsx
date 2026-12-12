import { useState } from "react";
import type { BankFinding, BankRevision, Json } from "../contracts.js";
import { parseExactJson } from "../contracts/json-numbers.js";
import { command, useResource } from "./api.js";
import { ErrorNotice, Field, date, json } from "./ui.js";

export function BankFindings({
  bankId,
  revision,
  onSaved,
}: {
  bankId: string;
  revision?: BankRevision;
  onSaved: () => void;
}) {
  const findings = useResource("banks.findings", { bankId });
  const refresh = () => {
    findings.refresh();
    onSaved();
  };
  const [showResolved, setShowResolved] = useState(false);
  const visible = (findings.data ?? []).filter(
    (finding) => showResolved || finding.status === "open",
  );
  return (
    <div className="panel-body stack">
      <div className="row">
        <div>
          <h3>Question findings</h3>
          <p className="subtle">
            Review suspected reference, wording, duplicate, and datasource
            issues. Corrections publish a new revision; previous evidence stays
            available.
          </p>
        </div>
        <button className="button secondary" onClick={refresh}>
          Refresh findings
        </button>
      </div>
      <ErrorNotice error={findings.error} />
      <label className="check-row">
        <input
          type="checkbox"
          checked={showResolved}
          onChange={(event) => setShowResolved(event.target.checked)}
        />
        <span>Include resolved findings</span>
      </label>
      {visible.map((finding) => (
        <Finding
          key={finding.id}
          finding={finding}
          revision={revision}
          onSaved={refresh}
        />
      ))}
      {!visible.length && (
        <p className="subtle">
          {findings.data
            ? "No open findings. Report a suspected issue from a saved run's question details."
            : "Loading findings..."}
        </p>
      )}
    </div>
  );
}
function Finding({
  finding,
  revision,
  onSaved,
}: {
  finding: BankFinding;
  revision?: BankRevision;
  onSaved: () => void;
}) {
  const [action, setAction] = useState("record");
  const [note, setNote] = useState("");
  const [reviewer, setReviewer] = useState("Local reviewer");
  const question =
    revision?.bankId === finding.bankId
      ? revision.questions.find((item) => item.id === finding.questionId)
      : undefined;
  const [review, setReview] = useState<{
    revisionId: string;
    expected: string;
  }>();
  const loadReference = () => {
    if (revision && question)
      setReview({ revisionId: revision.id, expected: json(question.expected) });
  };
  const stale = !question || !review || review.revisionId !== revision?.id;
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const sourceQuery =
    finding.resultId && finding.passId
      ? new URLSearchParams({
          result: finding.resultId,
          ...(finding.attemptId ? { attempt: finding.attemptId } : {}),
          score: finding.passId,
        })
      : null;
  const resolve = async (status: "accepted" | "dismissed") => {
    const publish = status === "accepted" && action !== "record";
    if (publish && stale) return;
    setPending(true);
    setError(null);
    try {
      await command("banks.resolve-finding", {
        findingId: finding.id,
        status,
        note,
        reviewer,
        reviewedBankRevisionId: publish ? review?.revisionId : undefined,
        exclude: status === "accepted" && action === "exclude",
        ...(publish && action === "correct" && review
          ? { expected: parseExactJson(review.expected) as Json }
          : {}),
      });
      onSaved();
    } catch (cause) {
      setError(cause);
    } finally {
      setPending(false);
    }
  };
  return (
    <article className="panel panel-body stack">
      <div className="row">
        <div>
          <span className="tag">{finding.kind}</span>{" "}
          <span className="tag">{finding.status}</span>
          <h4>{finding.title}</h4>
          <p className="subtle">
            {finding.questionId} · {date(finding.createdAt)}
          </p>
        </div>
        {finding.runId &&
          (sourceQuery ? (
            <a
              className="button secondary"
              href={`#/observe/${finding.runId}?${sourceQuery.toString()}`}
            >
              Open source evidence
            </a>
          ) : (
            <p className="subtle">
              Source evidence unavailable. This report does not identify a
              unique result and score for the recorded question revision.
            </p>
          ))}
      </div>
      <p>{finding.note}</p>
      {finding.resolution ? (
        <p className="subtle">
          Resolved by {finding.resolution.reviewer}.
          {finding.resolution.note && ` ${finding.resolution.note}`}
          {finding.resolution.bankRevisionId
            ? " A new question revision was published."
            : ""}
          {finding.resolution.evaluatorRevisionId && (
            <>
              {" "}
              Excluded by evaluator revision{" "}
              <code>{finding.resolution.evaluatorRevisionId}</code>.
            </>
          )}
        </p>
      ) : (
        <>
          <ErrorNotice error={error} />
          <Field label="Resolution">
            <select
              aria-label={`Resolution for ${finding.questionId}`}
              value={action}
              onChange={(event) => {
                setAction(event.target.value);
                if (!review && event.target.value !== "record") loadReference();
              }}
            >
              <option value="record">
                Accept finding without changing references
              </option>
              <option value="correct" disabled={!question}>
                Publish corrected expected answer
              </option>
              <option value="exclude" disabled={!question}>
                Exclude from future accuracy until reviewed
              </option>
            </select>
          </Field>
          {!question && (
            <p className="subtle">
              {revision
                ? "This question is missing from the latest bank revision."
                : "Loading the current question..."}
            </p>
          )}
          {action !== "record" && question && revision && (
            <>
              <p>
                Revision {revision.number} · {question.text}
              </p>
              {stale ? (
                <div className="notice">
                  The bank changed during review. Save a copy of any edits
                  before reloading.
                  <button className="button secondary" onClick={loadReference}>
                    Load latest reference
                  </button>
                </div>
              ) : (
                revision.id !== finding.bankRevisionId && (
                  <p className="notice">
                    This finding came from another revision. Check the current
                    reference before publishing.
                  </p>
                )
              )}
            </>
          )}
          {action === "correct" && review && (
            <Field label="Corrected expected answer (JSON)">
              <textarea
                aria-label={`Corrected expected answer for ${finding.questionId}`}
                rows={8}
                value={review.expected}
                readOnly={stale}
                onChange={(event) =>
                  setReview({ ...review, expected: event.target.value })
                }
              />
            </Field>
          )}
          {action === "exclude" && question && (
            <>
              <details>
                <summary>Current expected answer</summary>
                <pre>{json(question.expected)}</pre>
              </details>
              <p className="notice">
                Publishes an evaluator revision that marks this question as
                needing review. Existing scores keep their original question
                counts.
              </p>
            </>
          )}
          <Field
            label={
              action === "exclude"
                ? "Resolution note (up to 5,000 characters)"
                : "Resolution note"
            }
          >
            <textarea
              aria-label={`Resolution note for ${finding.questionId}`}
              rows={3}
              value={note}
              onChange={(event) => setNote(event.target.value)}
            />
          </Field>
          <Field label="Reviewer">
            <input
              aria-label={`Reviewer for ${finding.questionId}`}
              value={reviewer}
              onChange={(event) => setReviewer(event.target.value)}
            />
          </Field>
          <div className="actions">
            <button
              className="button primary"
              disabled={
                pending || !reviewer.trim() || (action !== "record" && stale)
              }
              onClick={() => void resolve("accepted")}
            >
              {pending
                ? "Saving..."
                : action === "correct"
                  ? "Publish correction"
                  : action === "exclude"
                    ? "Publish exclusion"
                    : "Accept finding"}
            </button>
            <button
              className="button secondary"
              disabled={pending || !reviewer.trim()}
              onClick={() => void resolve("dismissed")}
            >
              Dismiss finding
            </button>
          </div>
        </>
      )}
    </article>
  );
}
