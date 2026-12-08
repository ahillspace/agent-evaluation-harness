import { JsonEditor } from "./json-editor.js";
import { modelSettingsGuide } from "./json-guides.js";
import { validateModelSettings } from "../contracts/model-settings.js";
import type { Json, RuntimeCatalog, WorkspaceView } from "../contracts.js";
import type { SetupDraftProps } from "./setup-types.js";
import { ModelFields, RoleProvider } from "./model-fields.js";
import { Field } from "./ui.js";

export function AgentSettings({
  draft,
  set,
  catalog,
  connections,
}: Pick<SetupDraftProps, "draft" | "set"> & {
  catalog?: RuntimeCatalog;
  connections: WorkspaceView["connections"];
}) {
  let settings: ReturnType<typeof validateModelSettings> | undefined;
  let draftSettings: Record<string, Json> | undefined;
  try {
    const value: unknown = JSON.parse(draft.settings);
    if (value && typeof value === "object" && !Array.isArray(value))
      draftSettings = value as Record<string, Json>;
    settings = validateModelSettings(draft.harness, value);
  } catch {
    // The JSON editor shows the error; keep the invalid draft untouched.
  }
  return (
    <>
      <ModelFields
        catalog={catalog}
        harness={draft.harness}
        model={draft.model}
        onHarness={(value) => {
          if (
            draft.harness === "codex" &&
            value !== "codex" &&
            draftSettings &&
            "codeMode" in draftSettings
          ) {
            const next = { ...draftSettings };
            delete next.codeMode;
            set("settings", JSON.stringify(next, null, 2));
          }
          set("harness", value);
          set("model", "");
        }}
        onModel={(value) => set("model", value)}
      />
      <RoleProvider
        harness={draft.harness}
        label="Agent authentication"
        connections={connections}
        value={draft.providerConnectionId}
        onChange={(id, provider) => {
          set("providerConnectionId", id);
          set("providerConnectionProvider", provider);
        }}
      />
      <Field
        label="System prompt"
        required
        help="These instructions apply to every target question. Never place question-specific expected answers in the prompt."
      >
        <textarea
          aria-label="System prompt"
          rows={7}
          value={draft.prompt}
          onChange={(event) => set("prompt", event.target.value)}
        />
      </Field>
      {draft.harness === "codex" && (
        <div className="stack">
          <label className="check-row">
            <input
              type="checkbox"
              aria-label="Use Code Mode"
              checked={settings?.codeMode !== false}
              disabled={!settings}
              onChange={(event) => {
                if (!settings) return;
                set(
                  "settings",
                  JSON.stringify(
                    {
                      ...draftSettings,
                      codeMode: event.target.checked,
                    },
                    null,
                    2,
                  ),
                );
              }}
            />
            <span>Use Code Mode</span>
          </label>
          <p className="subtle">
            {settings
              ? "Turn off to use native calls for every tool."
              : "Correct the advanced settings JSON to change this option."}
          </p>
        </div>
      )}
      <details className="disclosure">
        <summary>Advanced agent settings</summary>
        <JsonEditor
          label="Advanced agent settings"
          value={draft.settings}
          onChange={(value) => set("settings", value)}
          guide={modelSettingsGuide(draft.harness)}
          validate={(value) => {
            validateModelSettings(draft.harness, value);
          }}
        />
      </details>
    </>
  );
}
