# Use the CLI

The CLI and web interface operate on the same local engine and saved workspace.
Start the server with `npm start` after building the project.
Run CLI commands from another terminal in the repository.

## Discover commands and inputs

```sh
node dist/cli.js --help
node dist/cli.js discover
node dist/cli.js workspace.get
```

Before building, use `npm run cli --` in place of `node dist/cli.js`.
The compiled entry point emits JSON without npm's script banner, which is useful for automation.
There is no separately installed `aeh` executable in this source checkout.

`--help` describes CLI syntax.
`discover` contacts the engine and returns operation names with validated JSON input schemas.
Use that catalog for authoritative fields, defaults, and supported settings.
Discovery does not launch an evaluation.

Choose one input source: `--file path.json`, `--json JSON`, or `--stdin`.
Use UTF-8 for files and standard input.
The engine accepts JSON requests up to 8,000,000 bytes.
The CLI sends validated JSON within that limit unchanged and tries compact serialization for larger inputs.
Commands and question imports reject repeated names within one JSON object, including equivalent Unicode escapes.
The CLI and HTTP API reject numbers that overflow or lose precision when parsed and saved.
When the schema allows strings, quote exact decimals and large IDs such as `"1.0000000000000001"` and `"9007199254740993"`.
The examples below use files to avoid shell-dependent JSON quoting.
Commands print one compact JSON value per line to keep deeply nested results small.
Failures return an `error` object and exit with code 1.

Use another local server with:

```sh
node dist/cli.js workspace.get --url http://127.0.0.1:4390
```

Alternatively, set `AEH_URL` in the CLI's environment.
The CLI accepts loopback HTTP endpoints only and refuses redirects.
The HTTP equivalent is `POST /api/commands/<operation>` with the same JSON body; discovery uses `GET /api/discovery`.

`connections.test` accepts a `connectionId` to test the current saved connection.
To test only the configuration you reviewed, also send `expected` with the connection's public `provider` and `settings` from `workspace.get`.
Include its `revision` in `expected` to detect a credential rotation as well.
The engine checks those values before contacting the provider.

When editing or deleting a connection, pass its `revision` as `expectedRevision` to `connections.save` or `connections.delete`.
If another client has changed the connection, read `workspace.get` and review the new version before retrying.
A successful response with `cleanupWarning` means the change took effect and the engine still needs to retire an old credential.
`workspace.get` reports `connectionCleanupWarning` while cleanup remains outstanding.

## Create a bank and launch a run

Save this small example as `bank.json`:

```json
{
  "name": "Arithmetic example",
  "questions": [
    {
      "id": "sum",
      "text": "What is 7 plus 5? Return a number.",
      "expected": 12,
      "tags": ["example"]
    }
  ]
}
```

Create the bank and inspect runtime availability:

```sh
node dist/cli.js banks.create --file bank.json
node dist/cli.js runtime.discover
```

Set `bankRevisionId` in `launch.json` to the top-level `id` returned by `banks.create`.
To publish edits with `banks.revise`, supply `bankId`, `name` and the full `questions` array.
Include the revision you edited as `baseRevisionId` so the engine rejects stale edits with `conflict`.
If that happens, use `banks.get` to reconcile your changes with the newest revision.
Omitting `baseRevisionId` skips this check.
Changing a question's text, context, authored guidance, effective table ordering or published answer format while its ID has an active exclusion requires review.
This includes bank-wide exclusions unless the question overrides the policy with `referenceDisposition: "usable"`.
To keep the listed exclusions, supply `baseRevisionId` and set `retainExclusionsForEvaluatorId` to the reviewed bank's `activeEvaluatorRevisionId`.
Otherwise, update the evaluator before revising the questions.

Choose a model ID from discovery.

```json
{
  "name": "Arithmetic baseline",
  "bankRevisionId": "REPLACE_BANK_REVISION_ID",
  "target": {
    "kind": "managed",
    "agent": {
      "harness": "codex",
      "model": "REPLACE_MODEL_ID",
      "systemPrompt": "Answer the question accurately using the required submission format.",
      "tools": [],
      "connections": []
    }
  },
  "repetitions": 1,
  "idempotencyKey": "arithmetic-baseline-1"
}
```

This example uses local Codex authentication and no external tools.
Launching invokes your provider and consumes its quota or paid usage.
For analytics questions, configure the required connections and tool allowlist through the discovered schemas or web setup.
Agent `settings` appear in discovery as a JSON object; the engine validates their per-harness rules when a run launches.
For [external targets](http-targets.md), `limits.timeoutMs` ranges from 1,000 to 600,000 milliseconds and defaults to 120,000.
See [Claude Code environment settings](configuration-guide.md#claude-code-environment-settings) for the `environment` setting.
Enabling `ENABLE_TOOL_SEARCH` there adds only the `ToolSearch` built-in to a Claude Code agent; `false` or unset adds no built-in tool.

```sh
node dist/cli.js runs.launch --file launch.json
```

Copy the returned `run.id` into `run-reference.json`:

```json
{ "runId": "REPLACE_RUN_ID" }
```

Inspect the run or its event history:

```sh
node dist/cli.js runs.get --file run-reference.json
node dist/cli.js runs.events --file run-reference.json
```

Use event cursors for incremental reads rather than repeatedly requesting the entire history.
`runs.observe` returns live observation without the full frozen manifest.
Set `includeEvents` to `false` in `runs.get` or `runs.observe` to skip event previews and preserve the input cursor.
`runs.attempt` takes `runId` and `attemptId` and returns the selected evidence with up to 5,000 activity events.
If the response includes `nextEventCursor`, pass it as `cursor` to `runs.attempt-events` with the same IDs.
Continue with each returned `cursor` until the event page is empty.

Reusing a launch idempotency key with identical input returns the original run.
Reusing it with different input is an error.
Use a new key for an intentional new evaluation.

## Control and recover a run

Save a control request as `control.json`:

```json
{ "runId": "REPLACE_RUN_ID", "action": "pause" }
```

```sh
node dist/cli.js runs.control --file control.json
```

Supported actions are `pause`, `halt`, `resume`, and `cancel`.
Check the available actions in `runs.get` or `runs.observe` before resuming.
If `resumeRequiresAcknowledgment` is true, an external request may already have run.
Review the interrupted attempts and include `"acknowledgeDuplicateWork": true` in `runs.control` only if repeating the work is acceptable.
See [control and recovery behavior](configuration-guide.md#control-and-recover-work).

To rerun failed questions after active work settles, save `retry.json`:

```json
{
  "runId": "REPLACE_RUN_ID",
  "idempotencyKey": "failed-questions-retry-1"
}
```

```sh
node dist/cli.js runs.retry-failed --file retry.json
```

This creates a linked run rather than changing original answers.
An optional `resultIds` array restricts the selection.
To confirm all currently failed slots, pass `retryEligibility.selectionDigest` from `runs.get` as `selectionDigest` and omit `resultIds`.
The engine rejects a changed selection.
Use the same idempotency key and input to recover an unconfirmed retry.
A change to `acknowledgeDuplicateWork` alone still returns the saved retry.
The engine checks the current acknowledgment before creating a new run.
The retry retains the original tool mode as well as its other frozen settings.
To try different agent settings, such as Codex `"codeMode": false`, reuse the configuration and create a new launch with the desired `questionIds` instead.
If the engine requires acknowledgment of possible repeated actions, inspect the prior attempts before setting `acknowledgeDuplicateWork` to `true`.

## Score saved answers

Save `score.json` with the evaluator revision you want to apply:

```json
{
  "runId": "REPLACE_RUN_ID",
  "name": "Reviewed comparison rules",
  "source": "deterministic",
  "evaluatorRevisionId": "REPLACE_EVALUATOR_REVISION_ID"
}
```

```sh
node dist/cli.js runs.assess --file score.json
```

If you omit `evaluatorRevisionId`, saved scoring uses the evaluator frozen at launch.
To apply later rules or exclusions, specify the reviewed evaluator revision explicitly.
Add `bankRevisionId` when applying a corrected compatible reference revision.
The operation creates a named assessment pass without another target invocation.
Deterministic assessment uses no model calls.
For model assessment, use `source: "llm"` with `judge`, or `source: "jev"` with `jevJudge`, following discovery schemas.
Model assessment can consume provider usage.
The CLI waits for the engine to complete the assessment.
For `runs.assess` and `runs.retry-assessment`, include a unique `idempotencyKey` on the first request to make retries safe.
If the connection drops, repeat the same operation with the same key and input to retrieve the existing pass, which may still be running.
The engine rejects a changed request under the same key for that operation.
Use a fresh key for a deliberate new pass.
Without a key, inspect the assessment passes with `runs.get` before repeating a request that may incur another charge.

Save a pass reference with `runId` and the returned assessment `id` as `passId`:

```json
{ "runId": "REPLACE_RUN_ID", "passId": "REPLACE_PASS_ID" }
```

Use the reference to inspect, select, or export that score:

```sh
node dist/cli.js runs.assessment --file pass-reference.json
node dist/cli.js runs.select-assessment --file pass-reference.json
node dist/cli.js runs.export-assessment --file pass-reference.json
```

`runs.retry-assessment` uses the same reference and creates a derived pass for failed judgments.
It does not rerun the target.

## Record a human review

Save `review.json` with the selected parent score and the decisions you want to change:

```json
{
  "runId": "REPLACE_RUN_ID",
  "parentPassId": "REPLACE_PASS_ID",
  "name": "Analyst review",
  "reviewer": "Reviewer name",
  "overrides": [
    {
      "resultId": "REPLACE_RESULT_ID",
      "verdict": true,
      "note": "Verified against the source and published question requirements."
    }
  ]
}
```

```sh
node dist/cli.js runs.review-assessment --file review.json
```

The result is a new human assessment pass; unchanged judgments and the original score remain available.
When `runs.assessment` returns a `reviewVersion` for a paused original, pass it as `expectedParentVersion` to check that the reviewed evidence is still current.
On `invalid_state`, read the assessment again and confirm your edits against the updated answers.
To exclude a result, set `"exclude": true`, use `"verdict": null` and explain the exclusion in `note`.
Combining an exclusion with a boolean verdict rejects the entire review.
For a failed execution with no valid answer, use `"verdict": false` and explain why it counts as incorrect in `note`.
Multiple overrides can mark a reviewed group of unanswered questions incorrect in one derived pass.
This records a human decision about the failure to answer, without inventing an answer or a Jev verdict.
An unanswered execution cannot be marked correct, and pending executions cannot receive a correctness override.
The failed attempt remains eligible for `runs.retry-failed`; that operation creates a linked execution run with the original frozen configuration.

For an individual `runs.review` record, an optional `scoreSetId` links the review to a score that includes the exact completed attempt.
If the answer arrived after that score was saved, choose a score that includes the answer or omit `scoreSetId` to record the review independently.

## Report and resolve a question finding

Use `banks.report-finding` with `bankId`, `bankRevisionId`, `questionId`, `kind`, and `title`.
To link evidence, include `runId` and `resultId`.
You can omit `resultId` when the run has exactly one result for that question.
Include `attemptId` to reopen a particular attempt for that result, even if a later retry supplied the graded answer.
Without `passId`, use the run's frozen bank revision.
The finding links to the original deterministic assessment and captures a snapshot if the run is still live.
To link a different assessment, supply its `passId` and the bank revision it used.

Use `banks.findings` with `bankId` to inspect decisions and open issues.
Send `banks.resolve-finding` the `findingId`, a `status` of `accepted` or `dismissed`, and an optional `reviewer` and `note`.
Accepting without a change records the decision alone.
To publish a correction, include the new `expected` value in the current answer format.
If the new value would introduce a different public answer format, edit the question separately.
To exclude the question instead, include `"exclude": true` and keep the reason in `note` within 5,000 characters.
A blank reason uses the finding title.
The resolution records the published `bankRevisionId` or `evaluatorRevisionId`.

Publication checks the question against the finding's source revision by default.
If the reference changed, inspect the latest revision with `banks.get` and pass its ID as `reviewedBankRevisionId` after review.
Changes to the question text, context, or evaluation guidance require a separate finding for the new task.
If another decision or publication conflicts, refresh the finding and bank before retrying.

## Automate research

`research.launch` takes a managed baseline launch configuration, researcher configuration, objective, permitted changes, and budgets.
Set `idempotencyKey` at the top level to replay the entire session, including its baseline.
If you copy a keyed Run request into `baseline`, move the key to the top level.
A baseline key alone is rejected.
For existing requests with both keys, keep both unchanged when replaying.
Its discovery schema describes `selectionMetric`, `allowResearcherStop`, `stopGuidance`, and the available limits.
The baseline and candidates invoke target providers; researcher turns also consume provider usage.

Use `research.get` to inspect session state, `research.turn` for a specific saved turn, and `research.control` for session controls.
Pass the zero-based index in the saved `turns` array to `research.turn`.
The decision's `invocation` number matches the evidence audit and counts interrupted calls, so numbers can skip.
Older decisions may have no invocation number.
Use `research.evidence` with `sessionId`, `runId` and an optional `resultId` to inspect saved results.
Each attempt returns up to 200 events per page.
If it includes `nextEventCursor`, pass that value as `eventCursor` with the same result to read the next page.
Set `includeGold` to true only when expected answers are needed.
The audit identifies the operator or researcher turn, the run and the result scope.
See [bounded research behavior](configuration-guide.md#run-bounded-research) before automating it.

## Compare saved runs

Use `runs.compare` with a `runIds` array of 2 to 100 unique IDs to compare runs using their current saved scores.
To check that the scores match what you saw in `runs.list`, include an optional `expectedPassIds` object mapping each run ID to its `selectedAssessmentPassId`.
Use `null` to expect the original deterministic score.
If a selection has changed, the command returns an `invalid_state` error.
Read `runs.list` again and verify the selected scores before retrying.
Omit `expectedPassIds` when comparing an explicit `evaluatorRevisionId`.
The discovery schema requires unique IDs and permits only one score selection method.
The engine also checks that the expected scores cover exactly the requested runs.
An explicit revision uses the most recently created score among published scores for that evaluator in each run.
The original score dates from launch, even if the run finishes after you publish a rescore.
Publishing an older preview later does not change its place in that order.
If a run has no such score, its score ID and accuracy are null and the comparison includes a warning.
Both modes leave intentionally excluded questions out of deterministic grading.
Comparisons require at least one eligible question slot and a deterministic verdict for every eligible slot when using deterministic scores.
Comparisons warn if a selected score omitted an eligible answer recorded later, or if the selected judges used different abstention or grading policies.
Restoring an excluded answer through human review counts the verdict without assuming a judge saw the answer.

## Reuse and export

Use `blueprints.save` with `name` and `runId` to save reusable launch settings.

Export the frozen target configuration as JSON:

```sh
node dist/cli.js runs.export-target --file run-reference.json
```

`runs.export-agent` is also available for managed agents.
Exports contain credential placeholders and omit private expected answers.
Configure the required credentials before reusing an export outside this workspace.

## Keep automation bounded

Use `discover` instead of copying a complete schema reference into scripts or prompts.
Preserve returned IDs, idempotency keys, event cursors, and errors.
Keep secrets out of command arguments and committed input files.
Use the web connection editor or controlled standard input for credential-bearing requests.
The same engine validation, lifecycle controls, and immutable evidence rules apply to CLI and web operations.
