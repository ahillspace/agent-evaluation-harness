import { hasDuplicateJsonMembers } from "../contracts/json-members.js";
import { JsonEditor } from "./json-editor.js";
import { useLayoutEffect, useRef, useState } from "react";
import {
  jevProfileSettingsSchema,
  type JevProfileRevision,
  type JevProfileSettings,
} from "../contracts.js";
import { command } from "./api.js";
import { notifyJevProfileChange } from "./bank-detail.js";
import { ErrorNotice, Field, Status, date, SectionIntro } from "./ui.js";
import { answerOnlyJevSettings } from "../contracts/answer-only-judge.js";

export function parseJevOverrides(text: string) {
  const value: unknown = JSON.parse(text);
  if (hasDuplicateJsonMembers(text))
    throw new Error(
      "Remove duplicate question IDs or fields from the Jev overrides.",
    );
  return jevProfileSettingsSchema.shape.questionOverrides.parse(value);
}

export function JevProfileEditor({
  bankId,
  profiles,
  activeId,
  draftId = activeId,
  onSaved,
  onSelect,
}: {
  bankId: string;
  profiles: JevProfileRevision[];
  activeId?: string;
  draftId?: string;
  onSaved?: (profile: JevProfileRevision) => void;
  onSelect?: (profile: JevProfileRevision) => void;
}) {
  const source =
    profiles.find((profile) => profile.id === draftId) ?? profiles[0];
  const [name, setName] = useState(source?.name ?? "Jev judging criteria");
  const [settings, setSettings] = useState<JevProfileSettings>(
    () => source?.settings ?? answerOnlyJevSettings(),
  );
  const [overrides, setOverrides] = useState(
    JSON.stringify(settings.questionOverrides ?? {}, null, 2),
  );
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<unknown>(null);
  // Refresh the catalog even after dismissal. Only this editor can apply its result.
  const select = useRef(onSelect);
  useLayoutEffect(() => {
    select.current = onSelect;
    return () => {
      select.current = undefined;
    };
  }, [onSelect]);
  const saved = (profile: JevProfileRevision) => {
    notifyJevProfileChange(bankId);
    onSaved?.(profile);
    select.current?.(profile);
  };
  const publish = async () => {
    setPending(true);
    setError(null);
    try {
      saved(
        await command("jev.profiles.publish", {
          bankId,
          name,
          activate: true,
          settings: jevProfileSettingsSchema.parse({
            ...settings,
            evidenceRequirement: "answer",
            questionOverrides: parseJevOverrides(overrides),
          }),
        }),
      );
    } catch (cause) {
      setError(cause);
    } finally {
      setPending(false);
    }
  };
  const fields = (
    <div className="panel-body stack">
      <div>
        <h3>Versioned Jev instructions and criteria</h3>
        <p className="subtle">
          Publishing creates a new bank profile. Saved runs and previous
          assessments keep their original version.
        </p>
      </div>
      <SectionIntro
        title="Jev criteria"
        description="Tell Jev how to compare submitted answers with the answer key and grading rules."
        details="These instructions apply only to the independent judge. Publishing saves a new version for future assessments; previous runs keep their recorded criteria."
      />
      <ErrorNotice error={error} />
      <Field label="Profile name">
        <input
          aria-label="Jev profile name"
          value={name}
          onChange={(event) => setName(event.target.value)}
        />
      </Field>
      <Field
        label="Judge instructions"
        help="These instructions apply to answer comparison. The target agent never receives judging criteria."
      >
        <textarea
          aria-label="Jev shared instructions"
          rows={4}
          value={settings.instructions}
          onChange={(event) =>
            setSettings({ ...settings, instructions: event.target.value })
          }
        />
      </Field>
      <Field
        label="Review confidence threshold"
        help="Low confidence adds a review warning and does not withhold the answer grade. Every completed comparison is graded correct or incorrect."
      >
        <input
          aria-label="Jev confidence threshold"
          type="number"
          min="0"
          max="1"
          step="0.05"
          value={settings.confidenceThreshold}
          onChange={(event) =>
            setSettings({
              ...settings,
              confidenceThreshold: Number(event.target.value),
            })
          }
        />
      </Field>
      <details className="disclosure">
        <summary>Answer correctness criteria</summary>
        <Field label="Check instructions">
          <textarea
            aria-label="Answer correctness instructions"
            rows={3}
            value={settings.checks.answer.instructions}
            onChange={(event) =>
              setSettings({
                ...settings,
                checks: {
                  ...settings.checks,
                  answer: {
                    ...settings.checks.answer,
                    instructions: event.target.value,
                  },
                },
              })
            }
          />
        </Field>
        {(["acceptable", "incorrect"] as const).map((label) => (
          <Field label={label.replaceAll("_", " ")} key={label}>
            <textarea
              aria-label={`answer ${label} criterion`}
              rows={2}
              value={settings.checks.answer.criteria[label]}
              onChange={(event) =>
                setSettings({
                  ...settings,
                  checks: {
                    ...settings.checks,
                    answer: {
                      ...settings.checks.answer,
                      criteria: {
                        ...settings.checks.answer.criteria,
                        [label]: event.target.value,
                      },
                    },
                  },
                })
              }
            />
          </Field>
        ))}
      </details>
      <details className="disclosure">
        <summary>Question-specific criteria</summary>
        <JsonEditor
          label="Jev question overrides"
          value={overrides}
          onChange={setOverrides}
          parse={parseJevOverrides}
          guide={{
            description:
              "Override judging instructions for specific question IDs. Omitted fields inherit the bank's criteria.",
            example: {
              q001: {
                instructions:
                  "Accept equivalent representations permitted by the grading rules.",
              },
            },
            fields: [
              {
                key: "Question ID",
                description: "An existing question ID mapped to its overrides.",
                values: "object",
              },
              {
                key: "instructions",
                description:
                  "Replace the shared instructions for this question.",
                values: "string",
              },
              {
                key: "checks",
                description:
                  "Override answer comparison instructions and acceptable or incorrect criteria using checks.answer.",
                values:
                  "object containing answer instructions and binary criteria",
              },
            ],
          }}
        />
      </details>
      <button
        className="button primary"
        disabled={pending || !name.trim()}
        onClick={() => {
          void publish();
        }}
      >
        {pending ? "Publishing..." : "Publish and activate profile"}
      </button>
      <details className="disclosure">
        <summary>Published profile versions ({profiles.length})</summary>
        {profiles.map((profile) => (
          <div className="history-row" key={profile.id}>
            <div>
              <strong>
                {profile.name} · revision {profile.number}
              </strong>
              <p>{date(profile.createdAt)}</p>
            </div>
            {profile.id === activeId ? (
              <Status value="active" />
            ) : (
              <button
                className="text-button"
                disabled={pending}
                onClick={() => {
                  setPending(true);
                  void command("jev.profiles.activate", {
                    bankId,
                    profileRevisionId: profile.id,
                  })
                    .then(() => {
                      setName(profile.name);
                      setSettings(profile.settings);
                      setOverrides(
                        JSON.stringify(
                          profile.settings.questionOverrides,
                          null,
                          2,
                        ),
                      );
                      saved(profile);
                    })
                    .catch(setError)
                    .finally(() => setPending(false));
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
  return (
    <fieldset className="judge-fieldset" disabled={pending}>
      {fields}
    </fieldset>
  );
}
