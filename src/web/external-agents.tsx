import { parseExactJson } from "../contracts/json-numbers.js";
import { JsonEditor } from "./json-editor.js";
import { useLayoutEffect, useRef, useState } from "react";
import type {
  ExternalTargetConfig,
  ExternalTargetRecord,
  TargetOutput,
} from "../contracts.js";
import { sameTarget } from "../contracts/targets.js";
import {
  httpTargetSchema,
  httpBodySchema,
  httpBindingsSchema,
} from "../contracts/http-target.js";
import { command } from "./api.js";
import {
  useCatalogMutation,
  useExternalAgents,
  useTargetSaving,
} from "./external-catalog.js";
import { Answer } from "./answer.js";
import { ErrorNotice, Field, Help, SectionIntro } from "./ui.js";

export function ExternalAgentEditor({
  record,
  initialTarget,
  onSaveStart,
  onSaved,
  onLaunchBlocked,
  onClose,
}: {
  record?: ExternalTargetRecord;
  initialTarget?: ExternalTargetConfig;
  onSaveStart?: () => void;
  onSaved?: (record: ExternalTargetRecord) => void;
  onLaunchBlocked?: (blocked: boolean) => void;
  onClose?: () => void;
}) {
  const mutate = useCatalogMutation();
  const activeSelection = useRef<ExternalTargetConfig | undefined | null>(null);
  useLayoutEffect(() => {
    activeSelection.current = initialTarget;
    return () => {
      activeSelection.current = null;
    };
  }, [initialTarget]);
  const initial = record?.target ?? initialTarget;
  const config = httpTargetSchema.safeParse(initial?.configuration);
  const original = config.success ? config.data : undefined;
  const [name, setName] = useState(initial?.name ?? "External agent");
  const [endpoint, setEndpoint] = useState(original?.endpoint ?? "");
  const [auth, setAuth] = useState(original?.authentication.kind ?? "none");
  const [header, setHeader] = useState(
    original?.authentication.kind === "api-key"
      ? original.authentication.header
      : "X-API-Key",
  );
  const [credential, setCredential] = useState("");
  const [body, setBody] = useState(
    JSON.stringify(
      original
        ? original.body
        : { question: null, context: null, answerFormat: null },
      null,
      2,
    ),
  );
  const [bindings, setBindings] = useState(
    JSON.stringify(
      original?.bindings ?? [
        { pointer: "/question", source: "question" },
        { pointer: "/context", source: "context" },
        { pointer: "/answerFormat", source: "answerFormat" },
      ],
      null,
      2,
    ),
  );
  const [answer, setAnswer] = useState(original?.answerPointer ?? "/answer");
  const [headers, setHeaders] = useState(
    JSON.stringify(original?.headers ?? {}, null, 2),
  );
  const [label, setLabel] = useState(original?.deploymentLabel ?? "");
  const [sample, setSample] = useState(
    "Describe what this agent can help with.",
  );
  const [error, setError] = useState<unknown>();
  const [busy, setBusy] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [warning, setWarning] = useState<string>();
  const sampleField = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    onLaunchBlocked?.(dirty || busy);
    return () => onLaunchBlocked?.(false);
  }, [dirty, busy, onLaunchBlocked]);
  const [preview, setPreview] = useState<unknown>();
  const [sampleResult, setSampleResult] = useState<TargetOutput>();
  const [saved, setSaved] = useState<ExternalTargetRecord | undefined>(record);
  const questionBinding = (() => {
    try {
      return httpBindingsSchema
        .parse(parseExactJson(bindings))
        .find((item) => item.source === "question")?.pointer;
    } catch {
      return undefined;
    }
  })();
  const questionField = questionBinding?.match(/^\/([^/~]+)$/)?.[1];
  const setQuestionField = (field: string) => {
    if (!field || /[~/]/.test(field)) return;
    try {
      const template = parseExactJson(body) as Record<string, unknown>;
      if (
        !questionField ||
        Array.isArray(template) ||
        !template ||
        typeof template !== "object"
      )
        throw new Error("Use advanced bindings for this request structure.");
      if (field !== questionField && Object.hasOwn(template, field))
        throw new Error("That request field already exists.");
      delete template[questionField];
      template[field] = null;
      const mapped = httpBindingsSchema
        .parse(parseExactJson(bindings))
        .map((item) =>
          item.pointer === questionBinding
            ? { ...item, pointer: `/${field}` }
            : item,
        );
      setBody(JSON.stringify(template, null, 2));
      setBindings(JSON.stringify(mapped, null, 2));
      setError(undefined);
    } catch (cause) {
      setError(cause);
    }
  };
  const authentication = saved
    ? httpTargetSchema.safeParse(saved.target.configuration).data
        ?.authentication
    : original?.authentication;
  const configuration = () => {
    const reference =
      authentication?.kind !== "none"
        ? authentication?.credentialReference
        : undefined;
    return httpTargetSchema.parse({
      endpoint,
      authentication:
        auth === "none"
          ? { kind: "none" }
          : {
              kind: auth,
              ...(auth === "api-key" ? { header } : {}),
              credentialReference: reference ?? "unbound",
            },
      body: parseExactJson(body),
      bindings: parseExactJson(bindings),
      answerPointer: answer,
      headers: parseExactJson(headers),
      ...(label ? { deploymentLabel: label } : {}),
    });
  };
  const target = (): ExternalTargetConfig => ({
    kind: "external",
    adapterId: "http",
    adapterVersion: 1,
    name,
    configuration: configuration(),
  });
  const clearFeedback = () => {
    setPreview(undefined);
    setSampleResult(undefined);
    setError(undefined);
  };
  const action = async (operation: () => Promise<void>) => {
    setBusy(true);
    clearFeedback();
    try {
      await operation();
    } catch (cause) {
      setError(cause);
    } finally {
      setBusy(false);
    }
  };
  const save = async () => {
    const draft = target();
    onSaveStart?.();
    const result = await mutate(
      () =>
        command("targets.save", {
          id: saved?.id,
          expectedRevision: saved?.revision,
          name,
          target: draft,
          ...(auth !== "none" && credential ? { credential } : {}),
        }),
      saved ?? (initialTarget && { target: initialTarget }),
    );
    if (activeSelection.current !== initialTarget) return;
    setCredential("");
    setDirty(false);
    setWarning(result.cleanupWarning);
    setSaved(result);
    onSaved?.(result);
  };
  return (
    <fieldset
      className="stack external-agent-editor"
      disabled={busy}
      onChangeCapture={(event) => {
        clearFeedback();
        if (event.nativeEvent.target !== sampleField.current) setDirty(true);
      }}
    >
      {onClose && (
        <div className="row between">
          <button className="button" onClick={onClose}>
            {dirty ? "Discard changes" : "Close editor"}
          </button>
          {dirty && (
            <p className="subtle">
              Save or discard these changes before starting a run.
            </p>
          )}
        </div>
      )}
      <ErrorNotice error={error} />
      {warning && (
        <p role="status" className="warning">
          {warning}
        </p>
      )}
      <Field label="Agent name" required>
        <input
          aria-label="External agent name"
          value={name}
          onChange={(event) => setName(event.target.value)}
        />
      </Field>
      <Field
        label="Endpoint URL"
        required
        help="A JSON POST endpoint that returns a final answer. Use HTTPS, or HTTP for a loopback development endpoint."
      >
        <input
          aria-label="Endpoint URL"
          type="url"
          placeholder="https://example.com/agent"
          value={endpoint}
          onChange={(event) => setEndpoint(event.target.value)}
        />
      </Field>
      <Field label="Authentication">
        <select
          aria-label="Endpoint authentication"
          value={auth}
          onChange={(event) => {
            setAuth(event.target.value as typeof auth);
            setCredential("");
          }}
        >
          <option value="none">None</option>
          <option value="bearer">Bearer token</option>
          <option value="api-key">API key header</option>
        </select>
      </Field>
      {auth === "api-key" && (
        <Field label="API key header">
          <input
            aria-label="API key header"
            value={header}
            onChange={(event) => setHeader(event.target.value)}
          />
        </Field>
      )}
      {auth !== "none" && (
        <Field
          label="Credential"
          help="Stored in your operating system credential store. Enter it again when changing the endpoint or request configuration."
        >
          <input
            aria-label="Endpoint credential"
            type="password"
            autoComplete="new-password"
            value={credential}
            placeholder={
              saved?.hasCredentials && authentication?.kind === auth
                ? "Saved reference, checked on use"
                : "Enter credential"
            }
            onChange={(event) => setCredential(event.target.value)}
          />
        </Field>
      )}
      <h3>Request and answer</h3>
      <Field
        label="Question field"
        help="The top-level JSON field that receives the question, such as question, prompt, or message. Use advanced bindings for nested fields."
      >
        <input
          aria-label="Question field"
          value={questionField ?? "Nested mapping: use advanced settings"}
          disabled={!questionField}
          onChange={(event) => setQuestionField(event.target.value)}
        />
      </Field>
      <Field
        label="Answer field"
        help="JSON Pointer to the returned answer, for example /answer or /result/text. Leave empty to evaluate the complete JSON response."
      >
        <input
          aria-label="Answer field"
          value={answer}
          onChange={(event) => setAnswer(event.target.value)}
        />
      </Field>
      <details className="disclosure">
        <summary>Advanced request settings</summary>
        <div className="stack">
          <Field
            label="Deployment label"
            help="Your reference label for the remote deployment. The harness cannot freeze or verify its implementation."
          >
            <input
              aria-label="Deployment label"
              value={label}
              onChange={(event) => setLabel(event.target.value)}
            />
          </Field>
          <Field
            label="Request body template"
            help="JSON values and existing slots. The bindings below replace those slots with public question data."
          >
            <JsonEditor
              label="Request body template"
              value={body}
              onChange={setBody}
              shape="any"
              parse={parseExactJson}
              validate={(value) => httpBodySchema.parse(value)}
              guide={{
                description:
                  "Build the JSON body your endpoint expects. Bindings replace existing slots with public question data.",
                example: { question: null, context: null, answerFormat: null },
                fields: [
                  {
                    key: "Your endpoint fields",
                    description:
                      "Fixed values stay unchanged; use null as a slot to fill through bindings.",
                    values:
                      "JSON objects, strings, numbers, booleans, arrays, or null",
                  },
                ],
              }}
            />
          </Field>
          <Field
            label="Public input bindings"
            help="Map a JSON Pointer to question, context, answerFormat, runId, questionId, repetition, or attemptId. No scripts or expected answers are available."
          >
            <JsonEditor
              label="Public input bindings"
              value={bindings}
              onChange={setBindings}
              parse={parseExactJson}
              shape="array"
              validate={(value) => httpBindingsSchema.parse(value)}
              guide={{
                description:
                  "Each binding fills an existing request-body slot. JSON Pointer paths start with /; use ~1 for / and ~0 for ~ in a field name.",
                example: [
                  { pointer: "/question", source: "question" },
                  { pointer: "/context", source: "context" },
                ],
                fields: [
                  {
                    key: "pointer",
                    description: "Existing slot in the body template.",
                    values: "JSON Pointer string, such as /question",
                  },
                  {
                    key: "source",
                    description:
                      "Public input to put into that slot. Expected answers are never available.",
                    values:
                      "question, context, answerFormat, runId, questionId, repetition, attemptId",
                  },
                ],
              }}
            />
          </Field>
          <Field
            label="Non-secret headers"
            help="A JSON object. Configure authentication above; credentials cannot go here."
          >
            <JsonEditor
              label="Non-secret headers"
              value={headers}
              onChange={setHeaders}
              parse={parseExactJson}
              guide={{
                description:
                  "Optional headers required by your endpoint. Configure authentication in the credential fields, never here.",
                example: { "X-Deployment": "evaluation" },
                fields: [
                  {
                    key: "Header name",
                    description:
                      "A non-secret HTTP header understood by the endpoint.",
                    values: "string values",
                    default: "no additional headers",
                  },
                ],
              }}
            />
          </Field>
        </div>
      </details>
      <h3>Try the connection</h3>
      {auth !== "none" && (
        <p className="subtle">
          Save the agent before testing a new credential or changed
          authenticated settings. Saving updates the catalog even if the sample
          fails.
        </p>
      )}
      <Field
        label="Sample question"
        help="Preview does not contact the endpoint. Send sample request invokes the remote agent and can cause billable work."
      >
        <textarea
          ref={sampleField}
          aria-label="Sample question"
          rows={2}
          value={sample}
          onChange={(event) => setSample(event.target.value)}
        />
      </Field>
      <div className="actions">
        <button
          className="button"
          disabled={busy}
          onClick={() =>
            void action(async () => {
              setPreview(
                await command("targets.preview", {
                  target: target(),
                  question: { id: "sample", text: sample, tags: [] },
                }),
              );
            })
          }
        >
          Preview request
        </button>
        <button
          className="button primary"
          disabled={busy}
          onClick={() => void action(save)}
        >
          Save external agent
        </button>
        <button
          className="button"
          disabled={busy}
          onClick={() =>
            void action(async () => {
              const draft = target();
              const previous = saved?.target ?? initialTarget;
              if (
                auth !== "none" &&
                (credential ||
                  !previous ||
                  !sameTarget(draft, { ...previous, name }))
              )
                throw new Error(
                  "Save the agent with its credential before testing changed authentication or request settings.",
                );
              const response = await command("targets.sample", {
                target: draft,
                question: { id: "sample", text: sample, tags: [] },
              });
              setSampleResult(response);
              setPreview(response.transport);
            })
          }
        >
          Send sample request
        </button>
      </div>
      {sampleResult && (
        <div className="answer-block">
          <div className="eyebrow">Sample answer received</div>
          <Answer value={sampleResult.answer} />
          <p className="subtle">
            The endpoint returned an answer. Samples are not graded.
          </p>
        </div>
      )}
      {preview !== undefined && (
        <details open={!sampleResult}>
          <summary>Request or response details</summary>
          <pre className="code-block">{JSON.stringify(preview, null, 2)}</pre>
        </details>
      )}
      <p className="subtle">
        Internal prompts, models, tools, and activity are managed by the
        external system.
      </p>
    </fieldset>
  );
}

export function ExternalAgentPicker({
  recordId,
  target,
  onChange,
  onLaunchBlocked,
  onSaveStart,
  reviewRequired,
}: {
  target?: ExternalTargetConfig;
  recordId?: string;
  onLaunchBlocked?: (blocked: boolean) => void;
  onSaveStart?: () => void;
  reviewRequired?: boolean;
  onChange: (target: ExternalTargetConfig, recordId?: string) => void;
}) {
  const resource = useExternalAgents();
  const saving = useTargetSaving(target, recordId);
  const [editing, setEditing] = useState<"add" | "edit">();
  const records = resource.data ?? [];
  const matches = records.filter(
    (item) =>
      (recordId === undefined || item.id === recordId) &&
      sameTarget(item.target, target),
  );
  const selected = matches.length === 1 ? matches[0] : undefined;
  return (
    <div className="stack">
      <ErrorNotice error={resource.error} />
      {resource.error && (
        <button className="button" onClick={resource.refresh}>
          Retry loading external agents
        </button>
      )}
      <Field label="External agent" required>
        <select
          aria-label="External agent"
          disabled={resource.stale}
          value={selected?.id ?? ""}
          onChange={(event) => {
            const record = records.find(
              (item) => item.id === event.target.value,
            );
            if (record && !resource.saving(record.id)) {
              onChange(record.target, record.id);
              setEditing(undefined);
            }
          }}
        >
          <option value="">
            {target
              ? `${target.name} (saved run configuration)`
              : "Choose an external agent"}
          </option>
          {records.map((item) => (
            <option
              key={item.id}
              value={item.id}
              disabled={resource.saving(item.id)}
            >
              {item.name}
              {resource.saving(item.id) ? " (saving)" : ""}
            </option>
          ))}
        </select>
      </Field>
      {target && (
        <div className="notice stack">
          <strong>{target.name}</strong>
          <p className="subtle">
            Your external system controls this agent. The harness sends
            questions and evaluates the answers.
          </p>
          <Help label="External agent ownership">
            System prompts, models, tools, and research are controlled outside
            this app. Timeout or cancellation stops local waiting and does not
            confirm remote cancellation.
          </Help>
          <pre className="code-block">
            {String(
              (target.configuration as { endpoint?: string }).endpoint ?? "",
            )}
          </pre>
        </div>
      )}
      {editing ? (
        <ExternalAgentEditor
          record={editing === "edit" ? selected : undefined}
          initialTarget={editing === "edit" ? target : undefined}
          onSaveStart={target ? onSaveStart : undefined}
          onSaved={(record) => onChange(record.target, record.id)}
          onLaunchBlocked={onLaunchBlocked}
          onClose={() => setEditing(undefined)}
        />
      ) : reviewRequired && target ? (
        <div className="notice stack">
          <p role="status">
            Setup still has the previous configuration. Choose a saved agent
            from the list or confirm the configuration shown above.
          </p>
          <button
            className="button"
            disabled={saving}
            onClick={() => onChange(target, recordId)}
          >
            Keep previous configuration
          </button>
        </div>
      ) : (
        <div className="row">
          {target && (
            <button
              className="button"
              disabled={
                resource.data === null ||
                resource.stale ||
                saving ||
                (selected && resource.saving(selected.id))
              }
              onClick={() => setEditing("edit")}
            >
              Edit external agent
            </button>
          )}
          <button className="button" onClick={() => setEditing("add")}>
            Add external agent
          </button>
        </div>
      )}
    </div>
  );
}

export function ExternalAgentSettings() {
  const mutate = useCatalogMutation();
  const resource = useExternalAgents();
  const [editing, setEditing] = useState<
    ExternalTargetRecord | null | undefined
  >();
  const [error, setError] = useState<unknown>();
  const [warning, setWarning] = useState<string>();
  return (
    <section className="panel">
      <div className="panel-heading">
        <h2>External agents</h2>
        {editing === undefined && (
          <button className="button" onClick={() => setEditing(null)}>
            Add external agent
          </button>
        )}
      </div>
      <div className="panel-body stack">
        <SectionIntro
          title="External agents"
          description="Connect an agent that already runs outside this app. The harness sends questions to its HTTP endpoint and evaluates the answers."
          details="The external system owns its prompts, models, tools, and internal observation. Configure its request format and authentication here, then select the saved agent in Run."
        />
        <ErrorNotice error={error ?? resource.error} />
        {warning && (
          <p role="status" className="warning">
            {warning}
          </p>
        )}
        {(resource.data ?? []).map((record) => (
          <div className="row saved-endpoint" key={record.id}>
            <div>
              <strong>{record.name}</strong>
              <p className="subtle">
                {String(
                  (record.target.configuration as { endpoint?: string })
                    .endpoint ?? "Reconfigure this endpoint before use.",
                )}
              </p>
            </div>
            <div className="actions">
              <button className="button" onClick={() => setEditing(record)}>
                Edit
              </button>
              <button
                className="button"
                onClick={() => {
                  setError(undefined);
                  void mutate(() =>
                    command("targets.delete", {
                      targetId: record.id,
                      expectedRevision: record.revision,
                    }),
                  )
                    .then((result) => {
                      setWarning(result.cleanupWarning);
                      setEditing((entry) =>
                        entry?.id === record.id ? undefined : entry,
                      );
                    })
                    .catch(setError);
                }}
              >
                Remove
              </button>
              <Help label="Removing a saved endpoint">
                Removing an endpoint keeps credentials needed by saved runs and
                samples.
              </Help>
            </div>
          </div>
        ))}
        {editing !== undefined && (
          <section className="stack" aria-label="External agent editor">
            <div className="row between">
              <h3>{editing ? "Edit external agent" : "New external agent"}</h3>
              <button className="button" onClick={() => setEditing(undefined)}>
                Close editor
              </button>
            </div>
            <ExternalAgentEditor
              key={editing?.revision ?? editing?.id ?? "new"}
              record={editing ?? undefined}
            />
          </section>
        )}
      </div>
    </section>
  );
}
