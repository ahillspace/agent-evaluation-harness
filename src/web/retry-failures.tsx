import { useState } from "react";
import type { RunView } from "../contracts.js";
import { command, navigate } from "./api.js";
import {
  clearRequestKey,
  requestDigest,
  reserveRequestKey,
} from "./pending-requests.js";
import { ErrorNotice, Modal } from "./ui.js";

export const failureLabels: Record<string, string> = {
  "provider-capacity": "Provider at capacity",
  "rate-limit": "Provider rate limit",
  authentication: "Authentication failed",
  configuration: "Configuration needs correction",
  "missing-answer": "No answer submitted",
  submission: "Answer submission rejected",
  tool: "Tool failure",
  harness: "Agent harness failure",
  timeout: "Attempt timed out",
  unknown: "Cause not established",
};

export async function retryFailed(
  workspaceId: string,
  input: {
    runId: string;
    selectionDigest: string;
    acknowledgeDuplicateWork: boolean;
  },
) {
  const storageKey = `aeh.retry-failed.v1:${encodeURIComponent(workspaceId)}:${input.runId}`;
  // A saved retry can change the warning before its response reaches this tab.
  const [digest, alternate] = await Promise.all([
    requestDigest(input),
    requestDigest({
      ...input,
      acknowledgeDuplicateWork: !input.acknowledgeDuplicateWork,
    }),
  ]);
  const idempotencyKey = reserveRequestKey(storageKey, digest, [alternate]);
  let result;
  try {
    result = await command("runs.retry-failed", {
      ...input,
      idempotencyKey,
    });
  } catch (cause) {
    // Only a definitive rejection can release a key before a successful reply.
    if (
      cause instanceof Error &&
      "code" in cause &&
      (cause.code === "duplicate_work_acknowledgment_required" ||
        cause.code === "invalid_input" ||
        cause.code === "invalid_state")
    )
      clearRequestKey(storageKey, idempotencyKey);
    throw cause;
  }
  try {
    clearRequestKey(storageKey, idempotencyKey);
  } catch {
    throw new Error(
      `Retry run ${result.run.id} was saved, but its retry key could not be cleared. Check Results before retrying.`,
    );
  }
  return result;
}

export function retryNavigation(
  button: Pick<HTMLButtonElement, "isConnected">,
) {
  const route = window.location.hash;
  return (result: RunView) => {
    if (button.isConnected && window.location.hash === route)
      navigate(`/observe/${result.run.id}`);
  };
}

export function RetryFailures({
  view,
  workspaceId,
}: {
  view: RunView;
  workspaceId?: string;
}) {
  const eligibility = view.retryEligibility;
  if (
    !eligibility ||
    !view.results.some((result) => result.status === "failed")
  )
    return null;
  // A live update that changes the selection requires a new confirmation and key.
  return (
    <RetrySelection
      key={JSON.stringify([
        workspaceId,
        view.run.id,
        eligibility.selectionDigest,
      ])}
      runId={view.run.id}
      workspaceId={workspaceId}
      eligibility={eligibility}
    />
  );
}

function RetrySelection({
  runId,
  workspaceId,
  eligibility,
}: {
  runId: string;
  workspaceId?: string;
  eligibility: NonNullable<RunView["retryEligibility"]>;
}) {
  const [open, setOpen] = useState(false);
  const [acknowledge, setAcknowledge] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<unknown>();
  const {
    resultIds,
    selectionDigest,
    requiresAcknowledgment: uncertain,
  } = eligibility;
  const settled = eligibility.available && !!workspaceId && !!selectionDigest;
  return (
    <>
      <button
        className="button secondary"
        disabled={!settled}
        title={
          settled
            ? "Retry execution failures without repeating completed answers"
            : (eligibility.reason ?? "Retry is not available")
        }
        onClick={() => setOpen(true)}
      >
        Rerun failed questions ({resultIds.length})
      </button>
      {open && (
        <Modal
          title="Rerun failed questions"
          onClose={() => {
            if (!pending) setOpen(false);
          }}
        >
          <div className="stack">
            <p>
              Retry {resultIds.length} unanswered questions using the same
              frozen questions, agent settings, and evaluation rules. Completed
              answers are excluded.
            </p>
            <p className="subtle">
              This creates a linked run. Original attempts, scores, and research
              decisions stay unchanged. New attempts can incur additional usage.
            </p>
            {uncertain && (
              <label className="check-row">
                <input
                  type="checkbox"
                  checked={acknowledge}
                  onChange={(event) => setAcknowledge(event.target.checked)}
                />
                <span>
                  Previous attempts might have performed tool actions or remote
                  work. Retrying can repeat those actions.
                </span>
              </label>
            )}
            {!settled && <p className="notice">{eligibility.reason}</p>}
            <ErrorNotice error={error} />
            <button
              className="button primary"
              disabled={!settled || pending || (uncertain && !acknowledge)}
              onClick={(event) => {
                if (!workspaceId || !selectionDigest) return;
                setPending(true);
                setError(undefined);
                void retryFailed(workspaceId, {
                  runId,
                  selectionDigest,
                  acknowledgeDuplicateWork: uncertain && acknowledge,
                })
                  .then(retryNavigation(event.currentTarget))
                  .catch(setError)
                  .finally(() => setPending(false));
              }}
            >
              {pending ? "Starting retry..." : "Start retry run"}
            </button>
          </div>
        </Modal>
      )}
    </>
  );
}
