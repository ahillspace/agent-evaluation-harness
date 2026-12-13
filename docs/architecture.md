# Architecture

## Dependency direction

React and the CLI call transport adapters, which call one application command dispatcher.
Application services own catalog rules, run lifecycle, research coordination, and evaluation requests.
Concrete SQLite storage persists records and an ordered event log.
Runtime ports encapsulate provider discovery, connection secrets, target execution, judging, and persistent researcher turns.
Evaluation reads immutable results and never reruns a target.

## Domain vocabulary

| Concept            | Meaning                                                                  |
| ------------------ | ------------------------------------------------------------------------ |
| Bank revision      | Published questions and expected evidence.                               |
| Evaluator revision | Published deterministic rules and optional custom code.                  |
| Blueprint          | Reusable agent and launch settings.                                      |
| Run                | One frozen configuration, question set, and repetition count.            |
| Result             | One question and repetition, with recorded execution attempts.           |
| Attempt            | A physical target invocation, including interrupted invocations.         |
| Assessment pass    | Named frozen judgments, coverage, and provenance over one Run.           |
| Score set          | Internal deterministic evidence under one evaluator revision.            |
| Research session   | One persistent researcher conversation and its ordinary child Runs.      |
| Human review       | A derived assessment pass with attributed edits and untouched judgments. |
| Jev profile        | Published bank-level instructions and criteria for classification.       |
| Jev assessment     | A saved classification request and result for one sealed attempt.        |

## Lifecycle ownership

The engine owns a single local workspace through an exclusive process lock.
It persists requested intent separately from observed run status.
Pause stops admissions and lets active attempts settle.
Halt stops admissions and interrupts active attempts; Resume starts fresh attempts for unfinished questions.
Cancel interrupts active work and becomes terminal only after cleanup settles.
Completed question results are never repeated on Resume.
Startup converts abandoned active work to resumable interruption and preserves partial events.
Runtime cleanup failures remain visible and prevent unsafe reuse of capacity.
Workers take pending and interrupted results in their original order from a partial SQLite index that omits running and settled results.
The runtime queues invocations that share a Tableau session credential and emits a waiting event before acquiring that connection.
Queued invocations remain cancellable and start provider processes only after admission.
If a control stops a managed attempt during process preparation, the engine records the interruption and excludes the unlaunched attempt from invocation counts and research spending.
Engine shutdown cancels Tableau connection checks still waiting for a session and lets admitted checks finish.

## Immutability and evidence

Published revisions and run manifests are append-only records.
Expected answers stay in engine-owned manifests and never cross the public question boundary.
New bank revisions publish a public answer format for typed tables using declared column names and types.
The catalog permits nulls in automatically derived formats because reference nullability does not establish a source constraint.
Explicit author formats retain their null rules, but cannot exclude nulls allowed by the reference declaration.
Expected rows, values, and counts remain private.
Public evaluation guidance exposes declared ordering requirements without reference rows.
The catalog rejects a public format that contradicts the declared reference structure.
Existing bank revisions and run manifests remain unchanged, including their frozen public formats.
Shared contract helpers generate the submission schema and validate its structure before the runtime seals an answer.
Malformed submissions return corrective feedback without recording an answer.
After recording an answer, later submissions receive an immutable-answer receipt without replacement or corrective retry instructions.
Every attempt preserves events and its final response.
Only completed, sealed responses become grading input.
Rescoring adds a score set and cannot change historical researcher decisions.
Explicit evaluator column aliases map reviewed submitted names to canonical reference names without changing saved answers.
Alias comparison preserves values, duplicate rows, row coverage, and ordering requirements, and rejects ambiguous mappings.
Typed table evaluation accepts a JSON-encoded row array without applying that conversion to arbitrary text answers.
Exports contain the saved Run's resolved agent settings and placeholder connection credentials.
They contain no question bank, expected answers, evaluator golds, or private secrets.

## Storage and schema ownership

`Database` exposes a typed record map and indexed queries scoped by Run, result, bank, session, or status.
SQLite constraints reject changes to published revisions, manifests, and settled attempt evidence.
A score set can move from preview to published while its assessments and reference revision remain fixed.
The database records schema version 7 and rejects a newer unknown version.
The transactional migration from version 1 preserves existing records and idempotency keys while adding classification records.
Version 3 extends blueprint immutability to target settings without rewriting existing record bytes.
Version 4 adds a durable workspace identity used to isolate browser drafts without changing existing Run evidence.
Version 5 adds named assessment passes and bank findings through a transactional record-table migration.
Version 6 stores per-judgment checkpoints and seals settled attempts and score sets, including their corrected references.
Version 7 freezes the attempt linked to a bank finding and stores deeply nested judgment evidence as tagged JSON text when the enclosing pass or score set would exceed SQLite's nesting limit.
Detailed reads restore the full JSON value, including for checkpoints recovered from version 6.
Deep native transcripts use tagged JSON text when an attempt or researcher turn would exceed the SQLite limit.
Completed and failed attempt details and metrics read the full transcript while summaries omit it.
Jev also stores deeply nested provider responses and HTTP attempt lists as tagged JSON text when the receipt would exceed the SQLite limit.
Usage and status stay queryable, and detailed reads restore the original response and attempts.
New hashes use locale-independent key ordering.
Updates preserve unchanged legacy fields in their stored order, and historical answer hashes can be checked against the original output bytes.
Older idempotency records contain only hashes, so replay can check the current and US English collation orders but cannot reconstruct every original locale.
The browser draft namespace combines the durable catalog identity with its canonical location so an independent copy cannot inherit another workspace's draft.
On POSIX systems new workspaces, catalogs and answer artifacts use owner-only permissions.
Existing directories and catalogs retain their permissions.
Future schema changes require an explicit transactional migration and recovery tests.
An exclusive SQLite transaction in a separate ownership file provides a crash-released local lock.
The ownership file contains no product records.

Run startup reconciles unfinished attempts before admitting work.
It also recovers missing deterministic assessments from sealed completed answers without another target or judge call.
The original score set waits for an assessment for each completed attempt, even when the Run is cancelled.
A terminal Run's original pass stays provisional until the eligible answers have their assessment outcomes.
Reads reconcile older prematurely sealed originals with recovered grades while preserving their stored bytes and the selected pass.
Evidence finalization uses a staging file and an atomic rename before saving its hash in SQLite.
Unreferenced staging files never become grading input.

## Observation queries

Workspace queries return catalog summaries and paginated Run summaries.
SQLite returns the latest bank count and revision number without sending reference rows to the application.
Run lists use frozen pass counts when available and read judgments for active checkpoints or legacy corrections.
Saved judge usage reads the pass status and harness once per pass before iterating over judgments.
An original judge request remains pending until its attempt appears in the Run's assessed attempts.
Initial Run reads include the frozen manifest; live observation reads omit that immutable payload.
SQL projections remove transcripts, custom grading details, and evaluator code before deserializing observation summaries.
Event previews use durable cursors and show up to 1,000 Unicode code points, including embedded zero bytes.
Assessment previews show up to 300 code points, and attempt history retains complete event messages.
Activity counts extract call identifiers from deeply nested journal events without changing the recorded payload.
Selected attempt queries return full evidence and assessments, while scoped event queries provide live tool details.
Research observation omits prior turn inputs and transcripts; a deliberate turn query retrieves full conversation evidence.
Jev observation includes classifications and status summaries; a deliberate assessment query retrieves the full request, response, and evidence.

## Independent classification

The application judging service owns bank profile publication, frozen selection, evidence assembly, and assessment publication.
The runtime classifier port resolves TypeSafe credentials and performs the bounded HTTP request.
Classification does not require a target harness process.
The existing LLM judge and Jev can operate independently or together, with separate assessments and spending records.
Jev answer verdicts use the completed binary answer classification.
The effective confidence threshold flags review without suppressing a correct or incorrect grade.
Evidence and reference review warnings remain visible independently and do not suppress a confident answer verdict.
Research selection uses the same answer-verdict rule.
`runs.reproject-jev` creates a new parent-linked assessment from recorded Jev classifications without invoking either provider or rewriting the source pass.

The comparison builder reads a sealed attempt and verifies its hash.
New Jev assessments store version 2 answer-comparison evidence with the public question, reference answer, submitted answer, and effective deterministic acceptance settings.
The provider receives only those four comparison fields and one answer classification question.
Tool calls, transcripts, agent instructions, final prose, previous assessments, and calibration examples stay outside the Jev request.
Original target evidence remains available in the Run, and historical version 1 Jev records remain readable without rewriting them.
Jev profile overrides inherit bank criteria unless an override explicitly replaces a field.

The request is checkpointed before HTTP admission.
An explicit provider token-limit rejection retries the identical comparison once with expanded context; ambiguous failures are not replayed.
Each HTTP attempt records its context window, and overload retries share a bounded deadline and retry budget.
Completed or failed assessments preserve their evidence and provider provenance; publication only changes their published state.
Preview publication performs no additional inference.
Startup marks unresolved judging requests explicitly instead of silently retrying potentially billable work.
Completed target evidence missing its configured original assessment receives an explicit unavailable assessment.
Research evidence retrieval exposes safe classification summaries without revealing profile criteria or raw requests.

## Module ownership

| Path               | Responsibility                                                    |
| ------------------ | ----------------------------------------------------------------- |
| `src/contracts.ts` | Public schemas, records, and runtime ports.                       |
| `src/application/` | Command dispatch and focused application services.                |
| `src/domain/`      | Pure lifecycle and input rules.                                   |
| `src/storage/`     | SQLite transactions, revision persistence, and events.            |
| `src/evaluation/`  | Deterministic scoring and bounded custom code.                    |
| `src/runtime/`     | Target adapters, connections, discovery, and process containment. |
| `src/server.ts`    | Local HTTP transport and static web delivery.                     |
| `src/cli.ts`       | JSON CLI transport client and discovery.                          |
| `src/web/`         | React presentation and form state.                                |

## Runtime infrastructure

`runtime/platform.ts` selects process and secret-store implementations at composition time.
Windows, macOS, and Linux use the same connection, provider, and invocation workflows.
Provider adapters do not choose an operating system or import concrete platform implementations.

`ProcessSupervisor` owns shared invocation scheduling, output bounds, deadlines, cancellation, and shutdown.
When preparing the Codex model catalog, the runtime waits for both commands and preserves any unresolved process cleanup even if the supervisor refused the other command.
Codex MCP calls use the invocation timeout instead of a shorter native per-tool default; the supervisor still enforces the total invocation deadline.
Selected Codex MCP tools expose their argument schemas at startup rather than requiring deferred tool search, with a 1 MiB schema compaction threshold.
External MCP calls use native JSON schemas because Code Mode can reduce complex nested argument types to unknown.
Codex's optional `codeMode` setting defaults to enabled for existing configurations; disabling it also exposes answer and evidence helpers as native MCP tools.
The shared MCP connection bridge filters tool catalogs and rejects unselected calls while preserving selected definitions, initialization instructions, resource methods, and tool or protocol errors.
Local bridge errors preserve the original numeric request ID even outside the safe integer range.
Bidirectional JSON-RPC request IDs are independent; a server request cannot consume the correlation for a client response.
Claude retains restricted access to its own native result files and read-only MCP resource helpers, without granting access to unrelated files or sessions.
OpenCode uses the version 2.3.2 configuration and CLI contract, native tool schemas, connection-scoped resource permissions, and the invocation's output budget.
Resuming OpenCode first checks local session metadata without starting MCP servers or calling a model, because its native resume command otherwise creates a missing session with the requested ID.
Repeated OpenCode completions for the same tool and message count once toward the allowance when their nonempty string part IDs match.
The provider call ID is used only when the part ID is missing or is not a string.
If the chosen ID is empty or is not a string, each occurrence counts separately and retains its own error.
When OpenCode exceeds the tool call limit or truncates a tool result, the runtime stops the process and records the failure without grading the answer.
It still processes complete usage packets received during shutdown within the process output limit.
Buffered steps count toward usage without clearing or replacing the response saved at the tool failure.
Bedrock forwards initialization instructions, complete input schemas, recoverable JSON-RPC errors, and available resource readers through Converse.
Its provider projection preserves text and structured data, renders supported image and PDF content, and excludes client-private `_meta` from model requests.
Unsupported media fails explicitly; it is never silently treated as usable text.
Native client transformations and model modality limits remain distinct from information discarded by an adapter.
The POSIX runner checks the original monotonic deadline immediately before starting the target, even if the engine is busy.
Process drivers own native launch, durable scope identity, cleanup, and startup recovery.
Windows Job Objects enforce hard descendant limits; macOS and Linux managed process groups support cooperative providers without claiming equivalent containment.
Executable resolution owns platform launcher mechanics separately from process coordination.

Connection services coordinate credential validation and replacement through `SecretStore`.
Secret infrastructure owns DPAPI, Keychain, or Secret Service access and local workspace ownership without depending on process supervision.
Versioned connection persistence records opaque references and recoverable cleanup intents.
Legacy ciphertext conversion is isolated from ordinary connection operations.

Automated import checks separate credential infrastructure, process infrastructure, connection services, and shared coordination.
Platform decisions belong in composition or executable-resolution mechanics.
The platform check covers static imports, TypeScript import assignments such as `import os = require("node:os")`, and awaited imports.
It follows local aliases through type assertions, non-null assertions, `satisfies` and object rest bindings.
Removing a named export from a namespace rest binding leaves the same property available through the retained default export.
Native Mac validation remains a release requirement; portable tests and configured CI do not substitute for recorded Mac execution.

## Research continuity

A completed baseline precedes the first researcher turn.
The initial bundle includes instructions, guidance, objective, configuration, mutation limits, budgets, and baseline identifiers.
It excludes banks, gold answers, transcripts, and prior configuration history.
The researcher requests evidence explicitly through a restricted read interface.
Gold retrieval creates an audit event.
The engine checks proposals against disclosed answers when recording the turn and before preparing a candidate, including proposals restored after an upgrade.
Each later turn resumes the exact provider conversation ID.
A malformed native protocol message invalidates the researcher decision before any proposed candidate launches.
Bedrock refuses to resume a checkpoint with invalid UTF-8 or repeated JSON fields before invoking the provider.
The Bedrock reader excludes a single unsent text prompt saved by earlier versions before dispatch, and refuses pending or ambiguous turn endings.
An empty, settled Bedrock checkpoint receives the initial instructions on that same conversation after interruption.
Pause withdraws Bedrock evidence helper setup until the first Converse request is admitted.
Admitted turns retain their helpers until they settle.
An unresolved evidence helper shutdown halts new work while preserving the received decision and usage for recovery.
Resume honors an older explicit stop for the current Run under the frozen stopping policy when no engine outcome was saved.
Startup finishes a saved session cancellation on its current child after recovering resources.
Context exhaustion or unavailable continuity stops the session without silently creating another conversation.
Each provider invocation and its pending input are checkpointed before admission.
Provider-native cumulative usage is counted once per conversation.
OpenCode usage includes cache reads and writes in input tokens and separate reasoning tokens in output tokens.
If a process output limit, invalid UTF-8 or a malformed packet interrupts OpenCode reporting, completed steps remain visible but the invocation total is unknown, even if process cleanup also fails.
An interrupted final packet with damaged UTF-8 also leaves the total unknown while preserving the original stop reason.
A complete final packet still counts without a trailing newline.
When the total is unknown, a research spending or token ceiling stops further admissions.
Identical step identifiers count once; conflicting duplicates or incomplete token components leave usage unknown.
Native usage packets with duplicate JSON member names remain visible as redacted text and leave the invocation usage unknown.
A Claude answer confirmed before a repeated submission remains valid at the native turn limit when only metering conflicts.
Claude metering includes per-message usage, per-model usage, final usage and cumulative cost.
Conflicting counts in any of them remain in the redacted transcript and make the invocation total unknown.
Duplicate receipt fields or conflicting terminal controls prevent this exception.
Missing cost stays unknown, and inclusive Codex counts do not receive additional cache or reasoning counts.
Target and independent judge usage contribute separately to research spending checks.
A halted child ends research for budget exhaustion only when the engine recorded a budget stop for its current execution.
Resume preserves that stop if the parent was interrupted before recording completion.
An interrupted invocation with unavailable usage stops further admissions under a configured spending ceiling.

## Evaluation policy ownership

Contracts define declarative comparison policies, calibration examples, public answer shapes, and score provenance.
Shared numeric and temporal parsers keep public submission validation consistent with deterministic grading.
The evaluation module applies explicit policies without provider calls or reference mutation.
The application validates policies against bank revisions, gates evaluator publication on labeled calibration cases, and freezes corrected references in new score sets.
The web app and CLI use the same calibration, preview, publication, and rescore commands.
Draft previews index original judgments by result ID and derive the change list from the same rows displayed for review.
Unscorable references remain distinct from incorrect answers, grading errors, and failed target execution.
Optional judges can abstain and never replace deterministic assessments automatically.

## Tradeoffs

A single local owner avoids distributed coordination and keeps lifecycle decisions inspectable.
SQLite and local artifacts suit a workstation app and do not provide multi-host scheduling.
Live Tableau data is not frozen by a Run manifest.
Comparisons identify differing question sets and evaluator revisions rather than presenting incompatible aggregates as equivalent.

## Target ownership and adapters

A Run freezes one target: a managed agent configuration or a versioned external adapter configuration.
The compatibility reader interprets existing agent manifests without modifying stored records or artifact hashes.
All new launches and blueprints write the target contract.
AgentConfig remains the configuration for managed targets, researchers, and local judges.

Application services own Run lifecycle, sample operations, evidence sealing, evaluation compatibility, and recovery journals.
TargetInvocations persists private resource checkpoints independently of immutable answer evidence for both samples and runs.
Startup recovers checkpoints before admitting work, including completed answers with unresolved resource cleanup.
Adapter recovery has a bounded deadline, receives frozen configuration, and never repeats the original question.
The registry blocks admission when cleanup is unconfirmed.

Runtime composition registers internal adapters that own validation, credential binding, public preview, invocation, recovery, and cleanup.
The external catalog stores public endpoint configuration and resolves scoped opaque references through SecretStore.
Authentication values never enter manifests, exports, events, or response evidence.
Native process readiness is lazy; external-only work does not require local harness executables or native process helpers.

Generic HTTP accepts one bounded JSON POST response and records answer-only evidence.
Halt and Cancel stop local waiting without claiming that remote work stopped.
Resume requires explicit duplicate-work acknowledgment when an interrupted request might still be running remotely.
Deterministic grading remains the default; trace-dependent evaluators and judges require compatible evidence before launch.
Malformed selected answers are completed evidence with an incorrect assessment after configured representation policies apply.
Transport and protocol failures remain execution failures.

The web app presents one target-first setup and one observation workspace.
External ownership hides local prompt, model, tool, and research controls.
Future runtime integrations add an adapter and its presentation configuration; they do not add a second Run engine.
See `target-adapters.md` for maintainer responsibilities and registration points.

## Configuration and execution recovery

Settings owns saved connection configuration; Run selects saved references and keeps a tab-local, workspace-scoped setup draft.
The storage layer provides a durable workspace identity instead of deriving one from mutable catalog content.
Draft serialization includes public configuration and credential references, and rejects credential fields in advanced JSON.
Research reuse reads the recorded session configuration rather than reconstructing a researcher from its child Run.
Runtime and UI share model-setting validation and harness/provider compatibility contracts.
Help overlays render outside panel clipping boundaries, and JSON editors share reference and validation behavior.

Failure classification is recorded with each physical attempt.
Automatic retries require trusted transient metadata and evidence that retrying has no side effects.
Every physical attempt enters the same cancellation-aware admission gate, including retries after reduced concurrency.
Research budgets are checked again after admission waits.
Failed-attempt usage contributes when known and remains unknown when unavailable.
Manual retry creates a linked Run with the identical frozen manifest and only selected failed result slots.
Original scores, attempts, and research decisions remain immutable; comparisons include actual question/repetition slots.

The built-in Bedrock runtime uses non-streaming Converse behind the managed runtime contract.
It uses the same supervised MCP bridge lifecycle, frozen tool allowlist, answer submission, and researcher evidence boundaries as local harnesses.
Research conversations preserve exact identity and recorded message history; unresolved requests cannot be silently resumed.
OpenCode's separate Bedrock path requires streaming support.

## Named assessment passes

One Run contains any number of named deterministic, LLM, Jev, and human assessment passes.
AssessmentPassService owns pass creation, retry, selection, human derivation, and exports through the common command dispatcher.
The evaluator continues to own deterministic scoring, and JevService owns recorded classification requests.
Score sets and per-request classification records remain detailed evidence behind the single pass selection presented by the app.
Published deterministic rescoring appears in the same pass list.

Every pass freezes its evaluator, reference revision, optional judge configuration, eligible result slots, exclusions, and source lineage.
While a pass runs, SQLite stores each changed judgment separately from the frozen configuration and starting judgments.
Live reads apply these checkpoints, including requests saved before provider admission.
Each saved Jev request links to its pass slot in the transaction that creates the classification record.
The service saves each result before further admissions, then seals the assembled pass and clears its checkpoints in one transaction.
Restart marks unfinished passes interrupted without repeating potentially billable requests.
Retry creates a new pass, carries successful judgments forward, and evaluates only failed or unfinished judgments with sealed target answers.
Completed abstentions and failed target executions do not become automatic judge retries.
Incompatible evidence requires a new assessment with compatible settings.
Findings can link to a named saved-answer pass once it finishes.
Automatic Jev reference findings are published in the same transaction that seals a completed or interrupted pass, including during recovery.
No assessment operation invokes the target agent.

Human derivation copies the entire parent judgment set and records reviewer, note, previous judgment, and timestamp for each edited result.
Failed executions accept notes, explicit exclusions, or an explicit incorrect human verdict with a reason.
The review dialog indexes eligible judgments once per selection and reuses the ordered result list while a reviewer edits notes.
That verdict assesses the failure to answer, preserves the failed attempt and its error, and never creates a submitted answer or a model judge result.
Correct verdicts still require completed, sealed answer evidence; pending and active executions cannot receive a correctness override.
Reviewing or retrying a paused original creates an immutable parent snapshot.
Pass exports include frozen references and judge request, response, error, and evidence-hash provenance when available.
Observation projections omit raw requests, responses, and reference payloads; deliberate pass reads retrieve them.

Accuracy uses correct answers divided by completed judgments with a correctness verdict.
Existing saved passes derive display rates from frozen counts without rewriting their evidence.
Research selection separately uses `eligibleOutcome`, correct answers divided by frozen eligible slots, and requires coverage that matches or exceeds the baseline.
Answered, judged, unjudged, failed, and excluded coverage remain visible independently.
Comparisons require equivalent selected sources, settings, reference answers, and eligible slots.
Live comparisons use grade summaries until completion.
When a comparison first saves an original deterministic pass, it reads complete deterministic grades without loading the separate judge responses.
When recovery restores original judgments, comparisons use those judgments for both coverage and judge policy.
For LLM assessments and their reviews, the comparison uses frozen question guidance and eligible slots, ignoring unused deterministic settings from the selected evaluator.
An empty eligible basis is not comparable.
A deterministic score still requires a verdict for each eligible slot after human review.
A note alone leaves a missing verdict unresolved.
Selecting a pass persists a Run preference without changing its manifest or historical research decisions.
When saved scoring requests overlap, the latest successful request selects its score unless the user has since made another selection.
A request rejected before scoring does not cancel selection of an earlier score.

Run duration is elapsed wall time and includes pauses.
Full attempt latency starts when the harness records the attempt.
Post-startup answer latency starts at the target's first recorded provider conversation event.
Both stop when the harness seals the answer, before grading.
The post-startup average and maximum include only completed answers with an in-range provider timestamp and expose the number measured.

Performance queries keep target, researcher, and judge usage separate.
Each field preserves its reported subtotal and counts pending and unreported invocations separately.
A field is unknown when invocations exist but none report that field; no invocations produce zero.
Stored `inputTokens` includes cached input and remains the budget-accounting total.
Presentation labels inclusive input as input tokens and never derives a merged uncached class.
Older target attempts recover cache from bounded provider usage events only when normalized input and output exactly match sealed usage.
OpenCode step completions that reuse an ID across different messages leave invocation usage unknown, even when their token counts match.
Within each attempt, the OpenCode journal and transcript use the same tool identity as the runtime allowance.
A provider call ID reused in a later message cannot transfer an error to an earlier tool.
For pre-v6 OpenCode targets, research budgets and performance reports use the exact sum of recorded step costs only when those steps reproduce the stored charge under the original calculation and match the sealed token counts.
Missing costs remain unknown, and the sealed evidence stays unchanged.
Recovery reads at most 4,096 usage events and 1 MiB per attempt, with a 1,000-entry least-recently-used cache for settled attempts.
Research admission retains exact historical OpenCode subtotals for up to 128 runs once their pre-v6 attempts have all settled.
New attempts on a resumed run count separately from that fixed subtotal.
Missing or inconsistent breakdowns remain unreported, and sealed evidence is never rewritten.
A partial SQLite index stores attempt identity, status, usage and the historical pause marker for research spending checks.
Startup replaces the earlier count-only index transactionally without changing saved records.
Admission reads compact index entries and checks event history only for possible legacy pauses.
Performance reports sum known decimal charges using the same arithmetic as research spending checks.
Cumulative researcher charges are subtracted and added in decimal arithmetic before rounding the per-run subtotal.
Claude tokens remain per turn and the spending check counts its cumulative cost once.
Strict budget accounting remains separate from partial display totals.
Research admission adds input and output counts as exact integers, including cached historical totals.
Budget reads preserve accepted token and cost ceilings across restart, including values beyond the safe integer range of the SQLite driver.
The run metric catalog is projected only for one Run's detail, through `runs.get` and `runs.observe`, so lists and comparisons never read transcripts.
The runtime's `summarizeActivity` port reads one sealed provider transcript into provider-neutral token classes, per-call prompt classes, and tool calls; it starts no process.
Claude model calls are distinct assistant message identifiers, output comes from the result event, and OpenCode steps and built-in Bedrock responses each count as one call.
Codex reports usage per turn, so its model call count remains unreported.
When Codex includes a cache write count, the projection subtracts both cache reads and writes from inclusive input to obtain new input.
The application reconciles sealed input against aggregate prompt classes or complete inclusive per-call counts with matching individual prompt classes.
Both require matching sealed output.
When only some Bedrock calls report a cache class, its total stays unknown while verified model calls and context sizes remain visible.
Tool calls are counted per tool and split into connection tools and harness or client tools by the bridge that served them.
Claude tool calls and errors remain visible when a text packet has only metering conflicts.
The reader ignores text packets with ambiguous call or result fields.
Connection tool errors are classified as schema validation, authentication, or query errors; harness tool errors stay separate.
Projected activity for settled attempts is cached in a bounded least-recently-used map of 20,000 attempts.
Copied judgments share a physical judgment identifier, so a retry does not double-count successful requests.
Research conversation usage contributes per-turn increments rather than repeatedly counting cumulative totals.
Bank findings link question revisions to saved Run evidence and preserve explicit accept or dismiss decisions.
Accepted corrections publish a bank revision, and accepted exclusions publish evaluator policy; existing evidence remains unchanged.

## Observation workspace

Live and saved Runs open on Questions, followed by Summary, optional Research, and Configuration.
A compact shared strip shows every saved assessment score with judgment coverage and errors.
Results presents one row per Run with one remembered assessment selection.
Question-bank and setup answer-size warnings are estimates and never block launch or truncate judging evidence.
The build includes a visible build identifier and a local build metadata endpoint.
No analytics dashboard or additional execution hierarchy is introduced.
