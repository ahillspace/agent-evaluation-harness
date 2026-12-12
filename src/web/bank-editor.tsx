import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { AnswerSize } from "./answer-size.js";
import type {
  BankRevision,
  EvaluatorRevision,
  Question,
} from "../contracts.js";
import { decodeUtf8 } from "../contracts/command-input.js";
import { ExactJsonError } from "../contracts/json-numbers.js";
import { changedQuestionExclusions } from "../contracts/question-task.js";
import {
  compactBankInput,
  formatTags,
  nextQuestionId,
  parseTags,
} from "./bank-draft.js";
import { command } from "./api.js";
import { parseExpectedAnswer, parseQuestions } from "./drafts.js";
import { replaceExpectedAnswer } from "../contracts/replace-expected-answer.js";
import { AnswerFormatSummary } from "./answer-format.js";
import { ErrorNotice, Field, Icon, Modal, Tabs, json } from "./ui.js";

interface QuestionDraft {
  key: number;
  question: Question;
  answerText?: string;
  tagText?: string;
  deriveFormat?: boolean;
}

function newQuestion(
  items: QuestionDraft[],
  previous: Question[],
): QuestionDraft {
  const id = nextQuestionId(
    items.map((item) => item.question),
    previous,
  );
  return {
    key: (items.at(-1)?.key ?? 0) + 1,
    question: { id, text: "", expected: "", tags: [] },
  };
}

function authoredQuestion(
  { question, answerText, tagText, deriveFormat }: QuestionDraft,
  index: number,
): Question {
  return replaceExpectedAnswer(
    tagText === undefined
      ? question
      : { ...question, tags: parseTags(tagText) },
    answerText === undefined
      ? question.expected
      : parseExpectedAnswer(answerText, `Question ${index + 1}`),
    deriveFormat ? "derive" : "preserve",
  );
}

function draftAnswerSize(draft: QuestionDraft, formError: unknown) {
  try {
    const answer =
      draft.answerText === undefined
        ? draft.question.expected
        : parseExpectedAnswer(draft.answerText);
    return <AnswerSize answer={answer} />;
  } catch (error) {
    // A failed publication already names the question at the top of the form.
    return formError instanceof ExactJsonError ? null : (
      <ErrorNotice error={error} />
    );
  }
}

export function BankEditor({
  source,
  evaluator,
  onClose,
  onSaved,
}: {
  source: BankRevision | "new";
  evaluator?: EvaluatorRevision;
  onClose: () => void;
  onSaved: (value: BankRevision, selectPublished: boolean) => void;
}) {
  // Browser Back can unmount the editor without invoking the dialog's close handler.
  const openingRoute = useRef<string | null>(null);
  useLayoutEffect(() => {
    openingRoute.current = window.location.hash;
    return () => {
      openingRoute.current = null;
    };
  }, []);
  const previous = source === "new" ? [] : source.questions;
  const [name, setName] = useState(source === "new" ? "" : source.name);
  const [questions, setQuestions] = useState<QuestionDraft[]>(() =>
    source === "new"
      ? [newQuestion([], previous)]
      : source.questions.map((question, key) => ({ question, key })),
  );
  const [mode, setMode] = useState("author");
  const [importText, setImportText] = useState("");
  const latestRead = useRef(0);
  const [reading, setReading] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const errorNotice = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (error) errorNotice.current?.focus();
  }, [error]);
  const [pending, setPending] = useState(false);
  const readFile = async (file: File) => {
    const version = ++latestRead.current;
    setError(null);
    setImportText("");
    setReading(true);
    try {
      const text = decodeUtf8(await file.arrayBuffer());
      if (version === latestRead.current) {
        setImportText(text);
        if (!text.trim()) setError(new Error("The selected file is empty."));
      }
    } catch (cause) {
      if (version === latestRead.current) setError(cause);
    } finally {
      if (version === latestRead.current) setReading(false);
    }
  };
  const update = (index: number, changes: Partial<QuestionDraft>) =>
    setQuestions((items) =>
      items.map((item, position) =>
        position === index ? { ...item, ...changes } : item,
      ),
    );
  const submit = async () => {
    setPending(true);
    setError(null);
    try {
      const payload = {
        name,
        questions:
          mode === "import"
            ? parseQuestions(importText, previous)
            : questions.map(authoredQuestion),
      };
      const exclusions =
        evaluator && source !== "new"
          ? changedQuestionExclusions(
              previous,
              payload.questions,
              evaluator.settings,
            )
          : [];
      if (
        exclusions.length &&
        !window.confirm(
          `These changed questions will remain excluded from accuracy.\n\n${exclusions.join("\n")}\n\nKeep the exclusions and publish? Cancel to review your edits or the evaluator.`,
        )
      )
        return;
      const value =
        source === "new"
          ? await command("banks.create", compactBankInput(payload))
          : await command(
              "banks.revise",
              compactBankInput({
                ...payload,
                bankId: source.bankId,
                baseRevisionId: source.id,
                retainExclusionsForEvaluatorId: exclusions.length
                  ? evaluator?.id
                  : undefined,
              }),
            );
      // Back can change the selected bank while this editor stays mounted.
      const route = openingRoute.current;
      if (route !== null) onClose();
      onSaved(value, route === window.location.hash);
    } catch (cause) {
      setError(cause);
    } finally {
      setPending(false);
    }
  };
  return (
    <Modal
      title={
        source === "new"
          ? "Create question bank"
          : "Publish a new question revision"
      }
      onClose={onClose}
    >
      {!!error && (
        <div tabIndex={-1} ref={errorNotice}>
          <ErrorNotice error={error} />
        </div>
      )}
      <fieldset className="judge-fieldset" disabled={pending}>
        <Field label="Bank name" required>
          <input
            aria-label="Bank name"
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder="Sales analytics"
          />
        </Field>
        <Tabs
          label="Question authoring method"
          value={mode}
          onChange={setMode}
          items={[
            { value: "author", label: "Write questions" },
            { value: "import", label: "Import JSON or CSV" },
          ]}
        >
          {mode === "import" ? (
            <div className="stack">
              <p className="subtle">
                JSON accepts a questions array or a bank export. CSV requires
                question and expected columns, with optional id and tags.
                Include stable IDs when changing or reordering questions.
                Separate CSV tags with a vertical bar (|). Publishing a typed
                answer shares its public format with the target. Expected values
                and result counts stay private.
              </p>
              <input
                aria-label="Import question file"
                type="file"
                accept=".json,.csv"
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  if (file) void readFile(file);
                }}
              />
              {reading && <p role="status">Reading questions...</p>}
              <textarea
                aria-label="Question import content"
                className="code-input"
                rows={13}
                value={importText}
                onChange={(event) => {
                  latestRead.current++;
                  setReading(false);
                  setError(null);
                  setImportText(event.target.value);
                }}
                placeholder={
                  "id,question,expected\nq1,What was total revenue?,12500"
                }
              />
            </div>
          ) : (
            <div className="stack">
              {questions.map((draft, index) => {
                const { question } = draft;
                const edit = (changes: Partial<Question>) =>
                  update(index, { question: { ...question, ...changes } });
                return (
                  <div key={draft.key} className="question-editor">
                    <div className="row">
                      <span className="eyebrow">Question {index + 1}</span>
                      <button
                        className="text-button danger"
                        disabled={questions.length === 1}
                        onClick={() =>
                          setQuestions((items) =>
                            items.filter((_, position) => index !== position),
                          )
                        }
                      >
                        Remove
                      </button>
                    </div>
                    <Field label="Question">
                      <textarea
                        aria-label={`Question ${index + 1}`}
                        value={question.text}
                        rows={2}
                        onChange={(event) => edit({ text: event.target.value })}
                      />
                    </Field>
                    <Field
                      label="Expected answer"
                      help='Enter plain text or JSON. Quote strings such as "123" or "true" to keep them as text. Expected values stay private.'
                    >
                      <textarea
                        aria-label={`Expected answer ${index + 1}`}
                        value={
                          draft.answerText ??
                          (question.expected === ""
                            ? ""
                            : json(question.expected))
                        }
                        rows={2}
                        onChange={(event) => {
                          if (error instanceof ExactJsonError) setError(null);
                          update(index, { answerText: event.target.value });
                        }}
                      />
                    </Field>
                    {question.answerFormat && (
                      <>
                        <AnswerFormatSummary format={question.answerFormat} />
                        <label className="check-row">
                          <input
                            type="checkbox"
                            checked={draft.deriveFormat ?? false}
                            onChange={(event) =>
                              update(index, {
                                deriveFormat: event.target.checked,
                              })
                            }
                          />
                          Derive a new public format from the expected answer.
                          This removes the current format for untyped answers.
                        </label>
                      </>
                    )}
                    {draftAnswerSize(draft, error)}
                    <details className="disclosure">
                      <summary>Public context and guidance</summary>
                      <Field
                        label="Public context"
                        help="Include definitions and other information the agent needs."
                      >
                        <textarea
                          rows={2}
                          aria-label={`Public context ${index + 1}`}
                          value={question.context ?? ""}
                          onChange={(event) =>
                            edit({ context: event.target.value || undefined })
                          }
                        />
                      </Field>
                      <Field
                        label="Authored evaluation guidance"
                        help="Managed agents see these instructions before the rules generated from evaluator settings. HTTP request mappings do not support this field."
                      >
                        <textarea
                          rows={2}
                          aria-label={`Authored evaluation guidance ${index + 1}`}
                          value={question.evaluationGuidance ?? ""}
                          onChange={(event) =>
                            edit({
                              evaluationGuidance:
                                event.target.value || undefined,
                            })
                          }
                        />
                      </Field>
                    </details>
                    <details className="disclosure">
                      <summary>Question ID and tags</summary>
                      <div className="form-grid">
                        <Field label="Question ID">
                          <input
                            aria-label={`Question ID ${index + 1}`}
                            value={question.id}
                            onChange={(event) =>
                              edit({ id: event.target.value })
                            }
                          />
                        </Field>
                        <Field
                          label="Tags"
                          help='Use tags to filter questions in Run setup. Separate tags with commas. Quote tags containing commas, such as "Portland, OR".'
                        >
                          <input
                            aria-label={`Tags ${index + 1}`}
                            value={draft.tagText ?? formatTags(question.tags)}
                            onChange={(event) =>
                              update(index, { tagText: event.target.value })
                            }
                            placeholder="revenue, aggregation"
                          />
                        </Field>
                      </div>
                    </details>
                  </div>
                );
              })}
              <button
                className="button secondary"
                onClick={() =>
                  setQuestions((items) => [
                    ...items,
                    newQuestion(items, previous),
                  ])
                }
              >
                <Icon name="plus" />
                Add question
              </button>
            </div>
          )}
        </Tabs>
      </fieldset>
      <footer className="modal-footer">
        <p>
          Publication creates an immutable revision. Existing runs keep their
          original questions.
        </p>
        <button
          className="button primary"
          disabled={
            pending ||
            !name.trim() ||
            (mode === "import" && (reading || !importText.trim()))
          }
          onClick={() => {
            void submit();
          }}
        >
          {pending ? "Publishing..." : "Publish bank"}
        </button>
      </footer>
    </Modal>
  );
}
