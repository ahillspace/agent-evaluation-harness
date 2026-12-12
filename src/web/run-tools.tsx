import type { WorkspaceView } from "../contracts.js";
import {
  additionalTableau,
  hasConnection,
  selectedTools,
  toolFields,
} from "./drafts.js";
import type { SetupDraftProps } from "./setup-types.js";
import { ToolCatalog, type ToolChoice } from "./tools.js";
import { Field } from "./ui.js";

export function RunTools({
  draft,
  workspace,
  set,
  discoveredTools,
  discoveringTools,
  discoverTools,
  reviewRequired,
}: Pick<SetupDraftProps, "draft" | "set"> & {
  workspace: Pick<WorkspaceView, "connections">;
  discoveredTools: ToolChoice[];
  discoveringTools: boolean;
  discoverTools: () => void;
  reviewRequired?: boolean;
}) {
  const selected = selectedTools(draft);
  const connections = workspace.connections.filter(
    (item) => item.provider === "tableau" && item.hasCredentials,
  );
  const extra = additionalTableau(draft);
  const missing =
    draft.connectionId &&
    !hasConnection(connections, "tableau", draft.connectionId);
  return (
    <>
      <Field
        label="Tableau connection"
        help="Connect the agent to your Tableau site. Credentials stay private."
      >
        <select
          aria-label="Tableau connection"
          value={draft.connectionId}
          onChange={(event) => {
            set("connectionId", event.target.value);
            set("resourceId", "");
            set("includeOtherTableau", false);
          }}
        >
          <option value="">No Tableau connection</option>
          {missing && (
            <option value={draft.connectionId} disabled>
              Saved Tableau connection unavailable ({draft.connectionId})
            </option>
          )}
          {connections.map((item) => (
            <option key={item.id} value={item.id}>
              {item.name}
            </option>
          ))}
        </select>
      </Field>
      {missing && (
        <p className="warning">
          Replace the unavailable connection or choose No Tableau connection.
        </p>
      )}
      {extra.length > 0 && (
        <label className="check-row">
          <input
            type="checkbox"
            checked={draft.includeOtherTableau}
            onChange={(event) =>
              set("includeOtherTableau", event.target.checked)
            }
          />
          <span>
            Also use the other saved Tableau connections
            {extra.map((binding, index) => (
              <small key={index}>
                {connections.find((item) => item.id === binding.connectionId)
                  ?.name ?? `Unavailable (${binding.connectionId})`}
                {binding.resourceId && ` · ${binding.resourceId}`}
              </small>
            ))}
            <small>
              The tool allowlist applies to every selected connection.
            </small>
          </span>
        </label>
      )}
      <p className="subtle">
        <a href="#/settings/connections">
          Manage Tableau connections in Settings
        </a>
        . Your setup draft stays saved when you leave this page.
      </p>
      {draft.connectionId && (
        <Field
          label="Datasource or resource ID"
          help="Suggest this Tableau resource to the agent. This guides its questions and does not restrict which resources the connection can access."
        >
          <input
            aria-label="Datasource or resource ID"
            value={draft.resourceId}
            onChange={(event) => set("resourceId", event.target.value)}
            placeholder="Optional resource ID"
          />
        </Field>
      )}
      <div className="row">
        <div>
          <h3>Available connection tools</h3>
          <p id="tool-discovery-help" className="subtle">
            {reviewRequired
              ? "Review the connection above before discovering its tools."
              : "Discover actual tools from the selected Tableau connection."}
          </p>
        </div>
        <button
          className="button secondary"
          aria-describedby="tool-discovery-help"
          disabled={
            !draft.connectionId ||
            !!missing ||
            reviewRequired ||
            discoveringTools
          }
          onClick={discoverTools}
        >
          {discoveringTools ? "Discovering..." : "Discover tools"}
        </button>
      </div>
      {!draft.connectionId && (
        <p className={selected?.length ? "warning" : "subtle"}>
          {selected?.length
            ? "Choose a Tableau connection or clear the tool allowlist before starting a run."
            : "Choose a connection above to discover its tools."}
        </p>
      )}
      {selected && discoveredTools.length > 0 && (
        <ToolCatalog
          tools={discoveredTools}
          selected={selected}
          onChange={(names) => {
            const fields = toolFields(names);
            set("tools", fields.tools);
            set("toolsAsJson", fields.toolsAsJson);
          }}
        />
      )}
      <details
        className="disclosure"
        open={!discoveredTools.length || !!draft.toolsAsJson}
      >
        <summary>Edit tool names manually</summary>
        {draft.toolsAsJson && (
          <p className={selected ? "subtle" : "warning"}>
            Enter a JSON array of nonempty tool names to preserve punctuation
            and whitespace. Clear the field to remove all tools.
          </p>
        )}
        <Field
          label="Tool allowlist"
          help={
            draft.toolsAsJson
              ? "Use one JSON string per tool. Spaces inside quotes are part of the name."
              : "Enter tool names, one per line or separated by commas. Tools outside the allowlist stay unavailable. Empty means no tools."
          }
        >
          <textarea
            aria-label="Tool allowlist"
            rows={9}
            className="code-input"
            value={draft.tools}
            aria-invalid={!selected}
            onChange={(event) => {
              set("tools", event.target.value);
              if (!event.target.value) set("toolsAsJson", false);
            }}
            placeholder="Enter the exact tool names from connection discovery"
          />
        </Field>
      </details>
      <details className="disclosure">
        <summary>Tool configuration details</summary>
        <p className="subtle">
          Connection settings and the selected resource are frozen at launch.
          Exported agent JSON preserves these settings.
        </p>
        <p className="subtle">
          The allowlist selects connection tools. It does not enable local
          harness tools.
        </p>
      </details>
    </>
  );
}
