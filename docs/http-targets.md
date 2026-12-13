# Evaluate an HTTP agent

Use an external target when the agent already runs in another system.
The harness sends questions and grades final answers.
The external system owns prompts, models, tools, routing, deployment, and internal observability.

## Configure an endpoint

1. Open **Settings > External agents**, or choose **Use an external agent** in Run Setup.
   Use **Add external agent** for a separate entry or **Edit external agent** to update the selection.
   Setup remembers the selected entry even when two agents share the same settings.
   When a reused Run matches multiple entries, select one before editing it or save the frozen configuration as a new entry.
2. Add a name and an HTTPS endpoint.
   HTTP is accepted only for loopback development endpoints.
3. Choose no authentication, a bearer token, or an API key header.
   Credentials use the operating system secret store.
   Keep secrets out of the URL, ordinary headers and request template.
   Header values and credentials must use printable ASCII without surrounding whitespace.
4. Set the question field and answer JSON Pointer.
   The defaults send `question` and select `/answer`.
5. Use **Preview request** to inspect the public JSON without making a network call.
6. If you entered a new credential or changed authenticated settings, use **Save external agent** before testing.
   Saving updates the catalog even if a later sample fails.
7. Use **Send sample request** to invoke the endpoint and inspect its answer.
   Samples can cause remote work.
   They never save catalog changes or count toward grades.
8. Save or discard any remaining changes, select a question bank, and start a Run.
   While an inline save is pending, you can still select and run another agent.
   If you reload or leave Setup before the save finishes, select a saved agent or confirm the previous configuration before starting a Run.

The default request body contains question text, public context, and public answer-format guidance.
Expected answers, private evaluator settings, and judge criteria never enter this request.

```json
{
  "question": "What is the total revenue?",
  "context": null,
  "answerFormat": null
}
```

The default response shape is:

```json
{ "answer": 42 }
```

Answers retain their JSON type, including strings, numbers, booleans, null, arrays, and objects.
Each object in the response must have unique field names, including fields outside the selected answer.
Samples and Runs accept up to 997 nested objects and arrays, counting the response root.
If a JSON number would lose precision when saved, the entire response fails validation.
Return exact decimal values or large identifiers as strings when the answer format allows them.
An empty answer pointer selects the entire response.
Advanced settings support a JSON body template, existing-slot JSON Pointer bindings, non-secret headers, and a deployment label.
Use each field name only once per JSON object in the template, bindings, and headers.
The editor flags duplicates and blocks preview, sample requests, and saving until you correct them.
Quote large numeric identifiers in templates if the endpoint accepts strings.
The editor rejects numbers that would lose precision.
Bindings can use question text, public context, answer format, Run ID, question ID, repetition, and attempt ID.
The HTTP mapping does not include `evaluationGuidance`.
Put required sort order or other instructions in the question text or a mapped public context field, then check **Preview request**.
No executable mapping scripts are supported.

## Understand controls and failures

Pause finishes active requests and stops new admissions.
Halt and Cancel stop local waiting; they cannot confirm that the remote agent stopped.
The dispatch event records submission to the HTTP client.
It does not confirm that the endpoint received the request.
A dispatched request can have unknown remote completion or an observed response that exceeded the evidence limit.
Resume requires acknowledgment before sending another attempt that could duplicate remote work.
The harness never automatically retries a failed request.

If a sample times out, the error tells you whether the harness sent no request or remote completion is unknown.
Check the external system before repeating a sample with unknown completion.
Sample request failures include the HTTP status when available.

The default request deadline is 120 seconds, configurable from 1 second to 10 minutes.
Request bodies are limited to 1 MiB and decoded response bodies to 4 MiB, subject to the configured evidence limit.
An endpoint can return uncompressed JSON or a complete gzip, deflate, or Brotli stream with no trailing data.
Redirects, cookies, invalid certificates, malformed UTF-8 or JSON, missing answer selections, and asynchronous 202 responses are unsupported.
HTTP 204 (No Content), HTTP 206 (Partial Content), and non-success statuses are execution failures.
If credential access fails before dispatch, the Run halts with the unsent question interrupted, even if the store reports the failure after the deadline.
A successful lookup that finishes too late still times out without sending the question.
Restore access to the original credential and resume to finish unsent questions.
HTTP 401 halts the Run so later questions are not sent with rejected authentication.
A received answer with the wrong public structure is completed evidence with an incorrect assessment, after configured representation policies apply.

## Review and reuse results

Observe shows request events, duration, final answers, and independent assessments.
Unobserved internal activity, model identity, usage, and cost are not invented.
Deterministic grading remains the default.
Custom evaluators and optional judges must declare that their checks can use answer-only evidence.
Incompatible checks are rejected before launch; saved-evidence judging records unsupported evidence without a provider call.

Results supports comparison, rescoring, human review, configuration reuse, and blueprints.
External JSON exports contain endpoint invocation settings and credential placeholders.
They cannot export the remote agent's system prompt or implementation.
Remote deployment changes remain outside the harness's control; a deployment label helps identify the version you intend to evaluate.

## Credential lifetime

For authenticated targets, `targets.list` reports `hasCredentials` when the saved reference belongs to this workspace.
Listing targets does not read the secret store.
The harness checks its availability when saving, sampling or launching.
Enter the credential again if it is unavailable.
Saving changed authentication creates a new credential version.
Use the `revision` from `targets.list` or `targets.save` as `expectedRevision` on edits and removals to reject stale changes.
The editor does this automatically.
A returned `cleanupWarning` means the catalog change succeeded and removal of an old credential is pending.
The harness retries cleanup on restart.
If the credential store is still unavailable, the workspace opens with a warning in Settings under Connections.
Restore access and restart to finish cleanup before editing the endpoint catalog.
Frozen Runs and sample snapshots retain their original version for execution, Resume, and resource recovery.
Removing a saved endpoint removes its catalog entry; credentials retained by historical snapshots remain workspace-owned.
There is no automatic purge of retained credential versions.
Exported JSON contains placeholders and cannot transfer authentication to another workspace.

## Headless operations

The CLI and web API call the same operations:

- `targets.list`, `targets.save`, and `targets.delete` manage endpoint configurations.
- `targets.preview` builds a request without dispatch.
- `targets.sample` sends an explicit sample request.
- `runs.launch` accepts `target.kind: "external"` with `adapterId: "http"` and `adapterVersion: 1`.
- Existing Run inspection, controls, comparisons, and rescoring apply to both target kinds.
- `runs.export-target` exports the relevant configuration scope.

Run CLI discovery to obtain the exact JSON schemas.
The legacy `runs.export-agent` operation remains available for managed targets.
