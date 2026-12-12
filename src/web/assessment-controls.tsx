import { useState } from "react";
import type { AssessmentPassSummary } from "../contracts/assessment-passes.js";
import { command } from "./api.js";
import { ErrorNotice, Help } from "./ui.js";

export const assessmentLabels = {
  deterministic: "Answer rules",
  llm: "LLM judge",
  jev: "Jev",
  human: "Human review",
};

export function selectedAssessment<T extends AssessmentPassSummary>(
  passes: T[],
  selectedId?: string,
) {
  return passes.find((pass) => pass.id === selectedId) ?? passes[0];
}

function scoreLabel(
  pass: AssessmentPassSummary,
  passes: AssessmentPassSummary[],
) {
  if (!passes.some((other) => other.id !== pass.id && other.name === pass.name))
    return pass.name;
  const revision = pass.basis.bankRevisionNumber ?? pass.basis.bankRevisionId;
  const duplicate = passes.some(
    (other) =>
      other.id !== pass.id &&
      other.name === pass.name &&
      other.basis.bankRevisionId === pass.basis.bankRevisionId,
  );
  return `${pass.name} · reference revision ${revision}${duplicate ? " · " + pass.id : ""}`;
}

export function AssessmentSelector({
  runId,
  passes,
  selectedId,
  onSaved,
  onSavingChange,
  disabled = false,
  label = "Saved score",
}: {
  runId: string;
  passes: AssessmentPassSummary[];
  selectedId?: string;
  onSaved: (id: string) => void;
  onSavingChange?: (saving: boolean) => void;
  disabled?: boolean;
  label?: string;
}) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<unknown>(null);
  // Disable the options during a save or refresh so the select keeps focus.
  const locked = disabled || pending;
  return (
    <div className="score-selector">
      <select
        aria-label={label}
        value={selectedAssessment(passes, selectedId)?.id ?? ""}
        disabled={!passes.length}
        aria-disabled={locked || !passes.length}
        onChange={(event) => {
          if (locked) return;
          const passId = event.target.value;
          setPending(true);
          onSavingChange?.(true);
          setError(null);
          void command("runs.select-assessment", { runId, passId })
            .then(() => onSaved(passId))
            .catch(setError)
            .finally(() => {
              setPending(false);
              onSavingChange?.(false);
            });
        }}
      >
        {!passes.length && <option value="">Awaiting assessment</option>}
        {passes.map((pass) => (
          <option key={pass.id} value={pass.id} disabled={locked}>
            {scoreLabel(pass, passes)}
            {pass.status === "completed" ? "" : ` (${pass.status})`}
          </option>
        ))}
      </select>
      <ErrorNotice error={error} />
    </div>
  );
}

const noVerdictLabels = {
  running: "Awaiting results",
  interrupted: "Interrupted",
  completed: "No verdicts",
};

export function AssessmentScore({
  pass,
  detailed = false,
}: {
  pass?: AssessmentPassSummary;
  detailed?: boolean;
}) {
  if (!pass) return <span className="subtle">Awaiting results</span>;
  const { coverage } = pass;
  return (
    <div className="assessment-score">
      <strong>
        {pass.judgedAccuracy === null
          ? noVerdictLabels[pass.status]
          : `${(pass.judgedAccuracy * 100).toFixed(1)}%`}
      </strong>
      <small>{`${coverage.correct} / ${coverage.judged} correct`}</small>
      <small>{`${coverage.judged} / ${coverage.eligible} judged`}</small>
      {(coverage.unjudged > 0 || coverage.errors > 0) && (
        <small>{`${coverage.unjudged} unjudged · ${coverage.errors} assessment errors`}</small>
      )}
      {coverage.excluded > 0 && <small>{coverage.excluded} excluded</small>}
      {detailed && (
        <>
          <small>
            {coverage.answered} answered · {coverage.incorrect} incorrect ·{" "}
            {coverage.reviewed} reviewed
          </small>
          <small>
            Accuracy uses completed judgments
            <Help label="Score coverage">
              Accuracy is correct judgments divided by completed pass or fail
              judgments. Unanswered questions, missing judgments, and assessment
              errors do not automatically count as incorrect. Marking an
              unanswered execution incorrect requires a review reason and keeps
              the original execution record. Coverage shows how many eligible
              questions have a judgment.
            </Help>
          </small>
        </>
      )}
    </div>
  );
}

export function AssessmentScores({
  passes,
  selectedId,
}: {
  passes: AssessmentPassSummary[];
  selectedId?: string;
}) {
  if (!passes.length) return <p className="subtle">Awaiting results</p>;
  return (
    <section
      className="assessment-scores"
      aria-label="All assessment scores"
      tabIndex={0}
    >
      {passes.map((pass) => {
        const label = scoreLabel(pass, passes);
        return (
          <article
            key={pass.id}
            className={`assessment-score-card${pass.id === selectedId ? " selected" : ""}`}
            aria-label={label}
          >
            <h2 title={label}>
              {label === "Original deterministic"
                ? "Deterministic"
                : label === "Original LLM judge"
                  ? "LLM judge"
                  : label === "Original Jev"
                    ? "Jev"
                    : label}
            </h2>
            <AssessmentScore pass={pass} />
          </article>
        );
      })}
    </section>
  );
}
