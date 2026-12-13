# Configure and operate evaluations

An evaluation run records how one frozen agent configuration answers selected questions.
Use the same bank across runs to compare configurations, and inspect evidence before changing the agent or scoring rules.

## Set up accounts and connections

Open **Settings** to inspect installed harnesses and manage reusable connections.
Discovery reports installed software, detected authentication, and available models when the provider supplies a catalog.
A listed model does not establish that your account has permission to use it.

| Harness                 | Authentication                                                                                       |
| ----------------------- | ---------------------------------------------------------------------------------------------------- |
| OpenAI Codex            | Local Codex sign-in for subscription access, or a saved OpenAI connection.                           |
| Anthropic Claude Code   | Local Claude Code sign-in for subscription access, or a saved Anthropic or Bedrock connection.       |
| OpenCode                | Local OpenCode authentication, or a compatible OpenAI, Anthropic, OpenRouter, or Bedrock connection. |
| Amazon Bedrock Converse | A saved Bedrock connection with a region and bearer token.                                           |

Install local harness CLIs separately and keep them on `PATH` when starting the engine.
Store API keys and bearer tokens in **Connections**, then choose the connection for the target, researcher, or judge that needs it.
These roles can use different providers and models.
Use HTTPS for model and Tableau endpoints, or HTTP for local loopback tests.
Leave credentials, query parameters and fragments out of these URLs.
When you change a saved connection's settings, enter its credential again and reselect the updated connection in any older setup.
You can rotate a credential while keeping the same settings.

### Connect through a company gateway

Choose the provider whose API protocol the gateway implements and enter its base URL.
For an Anthropic-compatible gateway, select Anthropic and its API-key or bearer authentication mode.
For a Bedrock gateway, supply the region and bearer token, and set the optional gateway URL.
Enter the gateway's model ID if it does not expose a model catalog.

The built-in Bedrock Converse harness uses non-streaming requests.
OpenCode's Bedrock integration requires ConverseStream support.
Claude Code on a Bedrock connection uses Bedrock's streaming invocation, so a gateway must pass the `application/vnd.amazon.eventstream` response through unchanged.
For a gateway that speaks the Anthropic Messages API instead, use an Anthropic connection with Claude Code.
Settings keeps discovery results with the connection revision you checked, even if an earlier save finishes later.
Connection discovery does not prove that a gateway accepts every model or invocation feature.

### Connect Tableau tools

Create a Tableau connection for the intended server and site, then test it from **Settings**.
Saved connection cards wrap long server addresses so you can check the full endpoint on narrow screens.
In **Run**, select the connection and allowed actions under **Tools**.
The engine manages the Tableau MCP process.
An empty selection exposes no Tableau tools.
Entering `*` or `tableau.*` alone allows every tool on each selected connection, including future tools.
If you mix a wildcard with tool names, only the named tools are available.
Editing the checklist removes the wildcard and keeps the selected names.
Tool names with commas, line breaks or surrounding spaces appear in a JSON array so reuse and checklist edits preserve exact names.
Clear the field to return to comma-separated or one-per-line entry.

Keep datasource references consistent across the question context, system prompt, and datasource setting.
A datasource ID provides prompt guidance; it does not restrict the account's underlying access.
Requests sharing a Tableau session credential can wait for that connection even when the run permits additional concurrency.

## Create a question bank

Open **Question banks** to create a bank or import validated JSON or CSV.
Publishing closes the editor and preserves any bank selection you made with browser navigation while editing.
Give each question a stable ID, clear text, and an expected answer.
Both the ID and text must include at least one non-whitespace character.
Use tags to organize subsets and public context to supply information the agent needs.
Use UTF-8 for imports.
For duplicate fields in a JSON question, the editor reports the question number and field path.
Question numbers start at 1 and nested array indices start at 0.
CSV files need a `question` or `text` column and an `expected` column.
Use unique, nonempty column names and the same number of fields in every row.
You can include an `id` column and separate entries in the `tags` column with `|`.
Use JSON for public context, grading guidance or explicit answer formats.

References can contain scalar values, JSON, or typed tables.
Large or deeply nested expected answers use compact JSON in previews, edits and bank exports.
This keeps every value while avoiding excessive indentation.
Expected answers can nest arrays and objects up to 995 levels because every run saves the complete bank, including unselected questions.
Typed declarations derive public answer formats without disclosing expected values or row counts.
Imports can supply an explicit `answerFormat`.
Published evaluation requirements describe applicable representation, duplicate, and ordering rules.

Publishing edits creates another bank revision.
An edit preserves the existing public answer format by default.
Choose **Derive a new public format** when a changed reference needs a different shape.
For an untyped reference this removes the previous format.
If the public answer format or effective table ordering changes, review any active accuracy exclusion before publishing.
If another editor published first, copy your changes before reopening the latest revision.
Existing runs retain their original questions, references, and grading settings.

Expected-answer size indicators estimate tokens from serialized content.
Yellow starts at approximately 2,000 tokens; red starts at approximately 32,000 tokens for the relevant Jev context estimate.
Judge requests also contain the submitted answer, instructions, and evidence, so a smaller reference does not guarantee that the complete request fits.

## Configure and launch a run

Use the setup sections in **Run**:

1. Choose **Agent under test**, then select a managed harness or saved external HTTP agent.
2. Select the model, account or connection, and system prompt for a managed agent.
3. Choose a bank and question subset under **Questions**.
4. Select the permitted Tableau actions under **Tools**, when needed.
5. Choose repetitions, concurrency, time limits, and optional judges under **Evaluation**.
6. Review the configuration and start the run.

Question filters cover search text, answer type, tags, and estimated answer size.
The tag filter matches tags exactly.
An empty tag appears as `""`, and quoted tags show spaces as `␠`.
Filtering changes visibility, not your existing selection.
Use **Select filtered**, **Deselect filtered**, or individual checkboxes to change selected questions.

A repetition evaluates every selected question again.
Concurrency controls simultaneous admissions; provider and connection limits can reduce actual parallel work.
Advanced JSON editors describe supported settings and validate input.
Enter each key only once per object in agent, judge, researcher and mutation settings.
Put credentials in **Connections**, not advanced JSON or prompts.

### Claude Code environment settings

A Claude Code agent can set a few documented Claude Code environment variables under `environment` in **Advanced agent settings**.
The values are part of the frozen agent configuration, so they appear in the run manifest and exported agent and count toward idempotency.

| Variable                                 | Accepted values                                     | Effect                                                                              |
| ---------------------------------------- | --------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `ENABLE_TOOL_SEARCH`                     | `true`, `false`, `auto`, or `auto:N` for N in 0-100 | Controls MCP tool search; `false` loads every tool upfront.                         |
| `DISABLE_PROMPT_CACHING`                 | `1`                                                 | Disables prompt caching for all models.                                             |
| `CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS` | `1`                                                 | Strips pre-release API headers and fields for gateways; this keeps tool search off. |

For example, `{"maxTurns": 40, "environment": {"ENABLE_TOOL_SEARCH": "false"}}` loads every selected Tableau tool upfront.
Claude Code performs tool search through its `ToolSearch` built-in tool, so the harness exposes that tool when `ENABLE_TOOL_SEARCH` is `true`, `auto`, or `auto:N` and experimental betas are enabled.
`ToolSearch` is the only built-in that tool search adds; shell, web, and agent tools stay unavailable, and only the selected tools can be called.
Claude's restricted native MCP result and resource readers stay available either way.
`ToolSearch` calls appear in the attempt's tool activity and count toward `maxTurns` like other tool calls.
When `ENABLE_TOOL_SEARCH` is `false` or unset, `ToolSearch` stays off.
Setting `CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS=1` keeps `ToolSearch` off even when tool search is requested.
Other variable names are rejected.
Names that look like credentials, and variables the harness controls such as `PATH`, `HOME`, `NODE_OPTIONS`, and the `ANTHROPIC_`, `AWS_`, `CLAUDE_CODE_USE_`, and `AEH_` families, are rejected with an explanation.
Other harnesses reject `environment`.

### Save and recover Setup

Setup drafts survive navigation and refresh within the same tab and workspace.
The draft key includes the workspace location.
Earlier drafts saved under the previous key and drafts from a different workspace copy do not load automatically.
Older copies of Runs and blueprints can contain tool names that are hard to distinguish from a list.
In **Tools**, compare the two previews before launching.
Choose **Use earlier list** to retry an unanswered launch with the same settings, including names separated by commas or line breaks and trimmed spaces.
Choose **Keep as one name** to preserve the exact text, then edit the JSON array if you need several exact names.
Editing the original text directly uses commas and line breaks as separators.
Changing the selection can start a separate run.
Review a connection in **Settings** if its public settings changed or an older draft omitted them.
Setup checks sites used by the target and the model connection used by the judge.
It skips Tableau sites saved only on an older judge.
Choose **Use current settings** to refresh the catalog, then check the tool names and model you selected.
Rotating a credential alone does not require another review.
Setup refreshes the available models and tools when it detects a rotation and keeps your model ID and selected tools.
If a gateway model lookup fails, Setup clears earlier suggestions and keeps the model ID you entered.
If a connection changes before discovery starts, Setup rejects the request before contacting the new site or model provider.
Review the connection in **Settings**, then retry discovery.
If the launch response is lost, retry the same settings in that tab to reopen the original run or research session.
Setup keeps a separate retry key for each unconfirmed request and sends no request if it cannot retain the key.
An older launch that omitted connection settings or included disabled early stopping guidance can report a conflict when retried.
Setup sends the reviewed connection settings with the original retry key and preserves the saved judge prompt for replay.
Check **Results** for that run before starting another evaluation.
A successful launch clears the draft and its matching retry key.
**Reset** discards the draft and all pending Setup retry keys for this tab and workspace.
After a reset, Setup waits until you focus the harness or model field, refresh models, or configure a managed role before checking local harnesses again.
Unavailable saved dependencies stay visible so you can replace them deliberately.

Changing the agent type preserves a timeout you set or copied.
For an external agent, choose a timeout between 1 and 600 seconds.
For external agents, configure request and response mapping in **Settings**.
Request preview does not call the endpoint; an explicit sample request does.
See [external HTTP agents](http-targets.md) for configuration and evidence limits.

## Inspect answers and scores

**Observe** opens the question list.
Select a question to inspect its submitted answer, reference, attempts, recorded activity, and judgments.
Selecting a question, attempt, or score updates the address without adding a browser history entry.
Reopening an Observe link restores the selections in that link.
Observe and human review show the author's reason and explanation when supplied for an empty table, null scalar, unanswerable question, or clarification request.
Open **Activity** or **Request activity** to follow new events for the selected attempt, including later assessments of saved answers.
If the selected score uses a different attempt, the assessment panel identifies both attempts and offers a button to open the graded one.
Use **Summary** for run-level outcomes and performance.
Execution failures and judge errors remain distinct from incorrect answers.

Choose a named saved score to inspect its judgments and coverage.
The **Correct answers** count follows the score shown in Observe.
When a linked score is loading or unavailable, its count stays hidden and other Run metrics remain visible.
Accuracy is `correct / judged`, where judged means a completed correct-or-incorrect decision.
Coverage shows how many eligible questions received those judgments.
Excluded questions, unanswered questions, errors, and abstentions are reported separately.

| Display      | Meaning                                                             |
| ------------ | ------------------------------------------------------------------- |
| Input tokens | Every prompt token sent on every model call, including cached text. |
| New input    | Prompt text the provider neither wrote to nor read from its cache.  |
| Cache write  | Prompt text the provider processed and stored in its cache.         |
| Cache read   | Prompt text the provider served from its cache.                     |
| Output       | Generated output, including reported reasoning tokens.              |
| Total        | Input tokens plus output.                                           |
| Model calls  | Model requests the target made, counted once per provider response. |
| Tool errors  | Errors returned by connection tools, split by kind in **Tools**.    |

New input, cache write, and cache read add up to input tokens when the provider reports all three.
Codex shows cache writes when the CLI reports them, including an explicit zero.
Older transcripts without a write count show Not reported.
Missing data does not mean zero.
Known subtotals remain visible with separate counts for pending and unreported requests.
Failed requests contribute usage when the provider reports it.

Repeated prompts, instructions, tool definitions, conversation history, and tool results can contribute input across several model calls.
Token totals therefore measure processed traffic, not the size of a single context window.
Research usage counts decisions made after the selected run, with cumulative conversation reports converted to deltas.

## Score saved answers

Choose **Score saved answers** to create a named score.
Select deterministic rules, an LLM judge, or Jev, then choose the applicable evaluator or reference revision.
The operation reads saved answers and does not rerun the target agent.

Deterministic grading is the default and uses no model calls.
Optional settings cover numeric tolerance, text normalization, answer representation, duplicate rows, column aliases, and explicit ordering and collation.
Use strict representation when the submitted format is part of the requirement.
Use compatible representation when lossless supported conversions are acceptable.
Keep duplicate-preserving comparison when repeated rows have meaning.
Specify ordering requirements explicitly when row sequence matters.

Under the bank's evaluator controls, preview a draft against saved answers and check calibration examples before publishing it.
If the active evaluator changes during calibration, review the new settings and exclusions before publishing and activating the draft again.
Publishing creates an immutable evaluator revision; activation chooses the default for future launches.
Select a corrected bank revision when the reference itself changes.

LLM judges return an independent verdict and can abstain when the evidence is insufficient.
Jev compares the submitted answer with the answer key and grading rules, with recorded confidence information.
Every valid completed Jev response produces a correct or incorrect grade; low confidence adds a review warning without withholding the grade.
Its request excludes tool calls, transcripts, and target-agent instructions.
Configure judge accounts and instructions independently from the target agent.
In **Score saved answers**, the model list and the assessment use the same reviewed judge connection.
If the gateway changes or an older configuration lacks its settings, review the connection before accepting the new settings.
Check the model ID after switching gateways because the dialog keeps your entry.
For both new runs and saved answers, the LLM judge keeps its model connection and ignores any tools and Tableau connections in its configuration.
The LLM judge compares the submitted answer with the reference using the frozen public question and guidance.
It receives no activity trace, so instructions that require tool calls or internal steps are unsupported.
For external targets, declare answer evidence when writing custom instructions.
These operations can incur provider usage.
See [independent judges](judging.md) for profile configuration and saved evidence.

Oversized or rejected judge requests appear as not judged with a specific error.
The engine preserves response evidence and does not silently truncate requests to create a verdict.
Use **Retry missing scores** after resolving judge failures; this creates another saved score.

## Review judgments and reference issues

Choose **Review judgments** on the selected score to record human decisions and notes.
The question, public context and evaluation guidance come from the frozen run.
The expected answer comes from the selected score, including any corrected reference.
The recorded and expected answers show JSON strings in quotes, including `""` for an empty string.
When submitted table columns and rows disagree, the review shows the full recorded JSON so you can inspect every field.
The new human score retains unchanged judgments and links to its parent.
Original computed scores remain available.
Choose **Mark unanswered incorrect** to apply a reason to up to 10,000 eligible failed executions in result order.
The displayed batch size updates as you edit the reason, review name or reviewer so the full request fits the 8 MB limit.
Check the count before saving.
For a larger run, save the first batch and repeat the action on the new score for the remaining failures.
Each batch preserves previously reviewed judgments.

For a suspected reference, wording, duplicate, or datasource problem, report a finding from question details.
Open the bank's **Findings** section to inspect source evidence, accept it, or dismiss it.
Older reports link to source evidence only when the saved Run identifies one matching result and the score uses the reported reference revision.
If the source is unavailable, the finding and its decision remain visible.
An accepted correction can publish a new reference revision.
For findings linked to a Run, keep the original task and table ordering instructions when correcting the answer.
An exclusion can publish evaluator rules that mark the question as needing review.
Existing scores keep their original question counts; score saved answers again to apply the revised basis.

## Control and recover work

| Control | Result                                                                          |
| ------- | ------------------------------------------------------------------------------- |
| Pause   | Stops admitting new work and lets active requests finish.                       |
| Halt    | Interrupts active work and retains unfinished questions for resume.             |
| Resume  | Starts fresh attempts for unfinished questions and preserves completed answers. |
| Cancel  | Interrupts work and makes the run or research session terminal after cleanup.   |

Controls on a research-owned run apply to the research session.
Resume does not restore an operating-system process.
If Codex cannot prepare its bundled model catalog before starting the target, repair the Codex installation and choose **Resume** to retry the unfinished question.
If a saved connection is unavailable or its settings have changed before a managed request starts, the run halts with the question unfinished.
If the connection was deleted, start a new run with a replacement connection.
Recreating it with identical settings gives it a different ID, and **Resume** keeps the original ID.
If the connection still exists, restore its original settings and supply valid credentials in **Settings**, then choose **Resume** to continue that question.
If two connections share a Tableau session on one server, assign each a distinct token before resuming.
After a restart, the engine reconciles interrupted work before admitting new requests.
A cleanup failure remains visible and blocks unsafe admission.
If cleanup fails during cancellation, the run stays in **Cancelling** until recovery finishes, even if the provider also reported a temporary capacity issue.
If cleanup is unresolved, restart the engine to retry recovery before resuming work.
For an interrupted HTTP request, check whether the external agent already did the work before acknowledging a possible duplicate.

Eligible transient failures receive up to two delayed retries with increasing backoff and jitter, for a maximum of three dispatched attempts.
Pausing a queued attempt before dispatch preserves its history without using a retry or increasing the next delay.
If the provider specifies a delay, automatic retries wait at least that long or stop when the delay exceeds 30 seconds.
Pause and Halt stop an idle retry wait immediately.
If a safe capacity rejection arrives while Pause drains active requests, the retry stays pending until Resume.
For research, Resume checks the pending retry against the remaining budget before another target or researcher can start.
Resume preserves reduced concurrency and waits out any remaining delay, including after a restart.
The runtime must establish that repetition is safe.
For native Codex capacity rejection, complete terminal evidence can establish that no work started, even when tools are configured.
Tool activity, uncertain execution, and external HTTP requests prevent automatic repetition.
Permanent authentication or configuration errors stop further admission instead of repeatedly retrying.

After active work settles, **Rerun failed questions** creates a linked run containing only failed question and repetition slots.
If you leave Observe before the request finishes, the retry remains available in Results and your new page stays open.
It uses the original frozen configuration and retains the original attempts and scores.
Observe and comparisons count distinct repetitions included in the retry.
For managed agents, the engine checks that each selected question’s frozen answer format works with its grading rules before retrying.
If an older configuration fails this check, start a new run with compatible rules.
Question rows keep their original repetition numbers.
The app checks the selected slots across all linked retries, including later runs created from the same original, and requires acknowledgment when prior actions could repeat.
A queued retry reserves the selected slots before it starts, so a concurrent request for the same work also requires acknowledgment.
For an external agent, the app skips the warning only when every attempt was confirmed unsent.
Resume also checks whether another linked run performed or started the same external work while this retry was stopped.
If the retry response is lost, repeat the same selection in the same tab to recover the linked run, even after reloading.
The warning may change while the request is pending.
Confirming the same selection recovers the saved run even if the warning changed.
If the list of failed slots changes while the dialog is open, reopen it to confirm the new selection.
Incorrect answers do not trigger automatic execution retries.

## Run bounded research

Enable **Research** while configuring a managed-agent run.
Choose a researcher, write its instructions, and specify permitted changes and budgets.
The researcher keeps its model connection and reads run evidence through a dedicated tool.
Target tools and Tableau connections in a copied researcher configuration are ignored.
Set the selection metric to deterministic, LLM, or Jev; enable the corresponding judge before launch when required.

The baseline completes before the researcher starts.
Each candidate launches an ordinary run with the same frozen evaluation basis.
A resumed session keeps the exact judge configuration frozen in its baseline, including historical system prompts.
Research compares effective settings, so explicitly enabling the default Codex Code Mode or adding a wildcard alongside named Tableau tools does not create a distinct candidate.
For Bedrock, omitting `maxOutputTokens` and setting it to 4096 count as the same configuration.
Reordering or repeating named tools leaves the selection unchanged and consumes no candidate slot.
The researcher keeps one provider conversation and retrieves detailed evidence when needed.
Explicit requests for expected answers are audited.
Keep credentials out of the research search space.
The harness rejects proposals that copy distinctive retrieved answers into a changed setting.
This check includes accepted string aliases and complete JSON answers in formatted or nested examples.
Review the proposed changes for paraphrases and short answers that can also occur in ordinary instructions.

Candidate disposition and session control are independent.
The researcher can keep an evaluated candidate and stop, or discard it and continue.
Candidate selection uses a fixed eligible denominator and rejects lower judgment coverage.
Unavailable judgments cannot improve a candidate by reducing the number of scored questions.
Objective order and weights guide the researcher without changing these checks.
Research summaries report total target input and output tokens across attempts and elapsed milliseconds from the first attempt to the end of the run.
An unavailable measurement appears as null.
The Research panel shows each request separately from the decision the engine accepted.
For older turns without a saved outcome the panel shows only the request.

**Allow researcher to stop early** controls voluntary stopping, and optional stop guidance describes your preferred stopping conditions.
Turning it off keeps the guidance in the Setup draft and leaves it out of the researcher's instructions.
When disabled, lack of improvement alone does not end research.
Hard budgets, cancellation, and concrete technical blockers can still stop it.
The candidate budget excludes the baseline.

Invocation, duration, researcher-turn, token, and cost budgets constrain further admissions.
Enter a positive whole number for the token budget and a positive dollar amount for the cost budget, or leave either field blank to omit that limit.
Incomplete entries stay in the draft until you correct or clear them before launch.
Token and cost ceilings are checked between invocations, so an active request can consume additional usage before returning.
Queued targets and original LLM judges check the remaining budget again before provider startup.
If a queued target is canceled before dispatch, its history remains visible and it consumes no target invocation, tokens or cost.
Missing usage stops research when the engine cannot evaluate a configured spending ceiling.
Pause withdraws queued researcher turns without spending a turn and lets an active researcher finish.
This includes provider setup, such as loading a model catalog or checking an existing conversation.
A setup cleanup failure remains visible.
Halt also withdraws queued turns, so Resume can reuse the completed baseline even before the first conversation starts.
Pause does not reset the duration budget.
Provider conversation continuity failure stops the session instead of opening another conversation.

## Compare, reuse, and export

Open **Results**, select 2 to 100 runs across pages, and choose **Compare**.
Choose each run's saved score deliberately and check the warnings for incomplete runs, missing grades or differences in evaluation settings.
A comparison shows a snapshot of progress and scores when you chose **Compare**.
Runs on other pages can change without updating the snapshot.
Close the window and choose **Compare** again to refresh all selected runs.
If the current page refreshes with changed progress or coverage for a compared run, the app hides the outdated scores.
Open a run from the comparison to inspect the exact score shown there, even if another window has since selected a different score.
Keep accuracy, coverage, and execution completion visible when choosing a configuration.

Choose **Reuse** in Results or **Reuse configuration** in Observe to start a fresh copy of the saved settings without launching work.
Research-run reuse also restores its research configuration.
Choose **Save blueprint** to retain reusable launch settings, then **Use blueprint** for another setup.

Choose **Export JSON** to obtain the frozen tested target configuration.
Managed exports include resolved agent settings and credential placeholders.
Distinct connections for the same provider receive separate placeholders, such as `${TABLEAU_PATVALUE}` and `${TABLEAU_PATVALUE_2}`.
External exports describe endpoint configuration rather than the remote agent's internal implementation.
Exports omit private expected answers and secrets.
Configure credentials and any required provider or tool environment before using an exported configuration elsewhere.

Use [the CLI](cli.md) to automate these workflows against the same engine.
