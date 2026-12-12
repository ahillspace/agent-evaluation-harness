import { useState } from "react";
import type {
  BankDetail,
  ConnectionRecord,
  JevJudgeSelection,
  JevProfileRevision,
} from "../contracts.js";
import { JevProfileEditor } from "./jev-profile.js";
import { hasConnection } from "./drafts.js";
import { Field, Modal } from "./ui.js";

export function JevConfiguration({
  value,
  onChange,
  connections,
  bank,
}: {
  value: JevJudgeSelection;
  onChange: (value: JevJudgeSelection) => void;
  connections: ConnectionRecord[];
  bank?: BankDetail;
}) {
  const [editing, setEditing] = useState(false);
  const [saved, setSaved] = useState<JevProfileRevision | null>(null);
  const missing =
    value.connectionId &&
    !hasConnection(connections, "typesafe", value.connectionId);
  const profiles = [
    ...(saved &&
    saved.bankId === bank?.bank.id &&
    !bank.jevProfiles.some((item) => item.id === saved.id)
      ? [saved]
      : []),
    ...(bank?.jevProfiles ?? []),
  ];
  return (
    <div className="stack">
      <div className="form-grid">
        <Field label="Jev connection" required>
          <select
            aria-label="Jev connection"
            value={value.connectionId}
            onChange={(event) =>
              onChange({ ...value, connectionId: event.target.value })
            }
          >
            <option value="">Choose a TypeSafe API key</option>
            {missing && (
              <option value={value.connectionId} disabled>
                Saved Jev connection unavailable ({value.connectionId})
              </option>
            )}
            {connections
              .filter(
                (item) => item.provider === "typesafe" && item.hasCredentials,
              )
              .map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name}
                </option>
              ))}
          </select>
          {missing && (
            <p className="warning">
              Choose an available Jev connection before using this judge.
            </p>
          )}
        </Field>
        <Field
          label="Jev model version"
          help="Use a pinned version so every assessment records a reproducible model selection."
        >
          <input
            aria-label="Jev model version"
            value={value.model}
            onChange={(event) =>
              onChange({ ...value, model: event.target.value })
            }
            placeholder="jev-1.13.0"
          />
        </Field>
      </div>
      <Field label="Jev criteria profile">
        <select
          aria-label="Jev criteria profile"
          value={value.profileRevisionId ?? ""}
          onChange={(event) =>
            onChange({
              ...value,
              profileRevisionId: event.target.value || undefined,
            })
          }
        >
          <option value="">Active bank profile at launch</option>
          {profiles.map((profile) => (
            <option key={profile.id} value={profile.id}>
              {profile.name} · revision {profile.number}
            </option>
          ))}
        </select>
      </Field>
      <p className="subtle">
        Jev compares the submitted answer with the answer key and grading rules.
        Every completed comparison is graded correct or incorrect; confidence
        can add a review warning. Tool calls, transcripts, and agent
        instructions are not sent. Results remain separate from deterministic
        grading and the LLM judge.
      </p>
      <button
        className="button secondary"
        disabled={!bank}
        onClick={() => setEditing(true)}
      >
        Edit instructions and criteria
      </button>
      <p className="subtle">
        Save judge credentials in{" "}
        <a href="#/settings/connections">Settings, Connections</a>. This run
        uses the saved connection selected above.
      </p>
      {editing && bank && (
        <Modal
          title="Jev instructions and criteria"
          onClose={() => setEditing(false)}
        >
          <JevProfileEditor
            key={JSON.stringify([
              bank.bank.id,
              value.connectionId,
              value.model,
              value.profileRevisionId,
            ])}
            bankId={bank.bank.id}
            profiles={profiles}
            activeId={bank.bank.activeJevProfileRevisionId}
            draftId={value.profileRevisionId}
            onSelect={(profile) => {
              setSaved(profile);
              onChange({ ...value, profileRevisionId: profile.id });
              setEditing(false);
            }}
          />
        </Modal>
      )}
    </div>
  );
}
