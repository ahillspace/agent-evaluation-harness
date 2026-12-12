# Acceptance criteria

## Engine and transport

- CLI discovery lists operations and their JSON schemas.
- CLI and HTTP launch, control, and inspect the same durable Run records.
- Reusing a launch idempotency key returns the original Run; conflicting payloads are rejected.
- A saved Run contains one immutable agent configuration and the requested repetitions.
- Restart preserves completed results and exposes interrupted work as resumable.
- Pause drains active work, Halt interrupts it, Resume preserves finished work, and Cancel remains terminal.
- Cursor reconnect returns durable observation events without creating duplicate work.

## Evaluation

- Target inputs and agent exports contain no gold answers.
- New typed table questions expose frozen column requirements without reference rows or values.
- Automatically derived public formats permit nulls without changing private reference null rules or existing revisions.
- Explicit public formats preserve author choices, permit wider nullability, and reject narrower nullability than the declared reference.
- Invalid submissions receive structural feedback and can be corrected before the answer is sealed.
- Submissions after sealing preserve the recorded answer and return a receipt that instructs the target to stop submitting.
- Reviewed column aliases rescore saved answers without ignoring wrong values, missing rows, or ambiguous mappings.
- The default evaluator handles exact, text, numeric, and JSON comparisons with explicit settings.
- Custom evaluator code has bounded time, memory, and output with no ambient filesystem or network.
- Disabled judging makes no judge calls.
- Judge errors and human reviews remain separate from deterministic verdicts.
- Draft preview shows changed scores without publishing or overwriting prior evidence.
- Publication, activation, reversion, and rescoring preserve revision history.
- Comparison reports incompatible evaluation bases.
- Jev can run independently of, or alongside, the LLM judge without replacing deterministic grading.
- Published Jev profiles preserve instructions, criteria, model selection, and question-specific overrides when configured.
- Jev requests contain only the question, answer key, grading rules, and submitted answer, with credentials and previous verdicts excluded.
- Complete attempt traces remain saved locally; historical Jev requests and optional evidence/reference classifications remain readable without modification.
- Every valid completed Jev response produces a correct or incorrect answer grade; confidence can flag review but does not withhold that grade.
- Evidence exceeding provider capacity produces an explicit error without silent truncation.
- Saved-evidence judging creates a separate assessment without another target invocation.
- Publishing a saved preview makes no provider call and preserves prior assessments.
- Classification probabilities, low-confidence review status, and provider errors remain distinct from an incorrect answer.

## Runtime and research

- Codex and OpenCode discovery reports installed harnesses and available authentication without fabricating models.
- Tableau connections can be configured and inspected without returning credential values.
- Target execution emits real normalized tool and message events.
- Every managed adapter preserves the selected MCP context available through a direct native connection, including nested argument schemas, server instructions, read-only resources, and tool error feedback.
- MCP allowlists constrain both catalog exposure and execution without discarding selected tool metadata or resource content.
- Local native-client wire tests exercise MCP context without live provider credentials or model charges.
- Invocations waiting for a shared Tableau connection emit a waiting event and remain cancellable before provider startup.
- OpenCode usage includes cache and reasoning components exactly once, deduplicates step identifiers, and preserves unknown usage and cost.
- Halting an attempt cleans up its process descendants.
- Research starts only after a completed baseline and retains the exact provider conversation ID.
- Research candidates launch through the same engine as manual Runs.
- Gold retrieval requires an explicit audited request.
- Research limits stop additional target and researcher admissions.

## Product

- Question banks supports creation, import, editing, and evaluator revision management.
- Question imports accept validated JSON and CSV with visible row errors.
- Question authoring supports expected JSON values, tags, and public context.
- Advanced tool selection exposes discovered tools and freezes the selected allowlist.
- Blueprint reuse copies a saved Run configuration into Setup without launching or adding a required hierarchy.
- Research exposes candidate and duration budgets, explicit decisions, and exact conversation continuity.
- Run Setup supports question selection, connection, harness, model, prompt, repetitions, and optional research.
- Observe shows question progress, actual activity, answer, grading, and acknowledged controls.
- Results supports saved observation, comparisons, human review, rescoring, blueprints, and tested agent JSON export.
- Refresh preserves selected records and never launches work.
- Keyboard navigation and narrow layouts remain usable.
- No synthetic telemetry is presented as a real provider result.

## Evaluator reliability

- Decimal precision and tolerances can apply independently to declared numeric columns.
- Calendar dates and timezone-qualified instants use explicit comparison policies with strict validation.
- Explicit extraction and scalar singleton policies preserve missing, extra, and contradictory answer distinctions.
- Top-k alternatives require a complete reference pool and preserve rank, membership, and duplicate counts.
- Reference defects can produce unscorable outcomes with a reason and visible coverage.
- Labeled acceptable and unacceptable examples calibrate evaluator drafts without target calls.
- Publication rejects failed calibration cases and validates against the latest bank revision.
- Saved answers can be previewed and rescored against an explicitly selected compatible reference revision without changing the original Run.
- Scalar and list submission formats disclose structure without exposing expected values or cardinality.
- Optional LLM judges can abstain when available evidence cannot support a verdict.

## Validation record

Record executed unit, integration, browser, and bounded provider checks in the final delivery report.
Clearly distinguish implementation coverage from checks blocked by local authentication or unavailable provider software.

## Observation redesign

- One Run supports named deterministic, LLM, Jev, and human assessment passes with frozen configurations and references.
- Saved-answer assessment and retry never rerun a target; retry carries successful judgments forward.
- Failed and oversized judge requests remain unjudged errors with inspectable request and response evidence.
- Human review preserves untouched judgments and records attributed overrides.
- Failed executions can be explicitly marked incorrect with a reason while preserving their failed attempt and absence of a submitted answer.
- A correctness override cannot mark an unanswered execution correct or grade a pending execution.
- Codex supports an explicit native MCP tool mode without changing the default execution mode of saved configurations.
- Results remembers each Run's selected pass and shows correct / judged accuracy with separate coverage.
- Research selection retains a fixed eligible objective and coverage guard.
- Unknown target, researcher, and judge usage appears as unknown instead of zero.
- The Run headline shows correct answers, input tokens including every cache class, output tokens, model calls, mean answer time, and connection tool errors.
- The Summary expands into Tokens, Tools, Time, Reliability, and Researcher and judges sections and remembers which sections are open.
- Token detail shows new input, cache write, cache read, output, and total separately, and provider-omitted classes appear as Not reported.
- Question findings link saved evidence and require an explicit decision before publishing corrected references or exclusions.
- Live and saved Runs open on Questions, followed by Summary, Research when applicable, and Configuration.
- The built app exposes its build identifier, and the analytics dashboard remains outside this redesign.

## External targets

- Generic HTTP sends public questions, context, and answer-format guidance without gold answers or evaluator criteria.
- Preview performs no network operation; sample requests explicitly invoke the configured endpoint.
- Request mappings preserve JSON types and use declarative JSON Pointers without executable scripts.
- Credential storage supports none, bearer tokens, and API key headers without exposing secret values.
- Transport enforces deadlines, size limits, TLS validation, no redirects, no automatic retries, and loopback-only HTTP.
- Missing selections, malformed JSON or UTF-8, asynchronous responses, and non-success statuses are execution failures.
- Invalid public answer structure remains completed evidence and receives an incorrect assessment after representation policies apply.
- Pause drains work; Halt and Cancel preserve uncertain remote completion; Resume requires acknowledgment before possible duplicate work.
- Both sample and Run checkpoints recover through the same bounded adapter lifecycle without resending questions.
- Unresolved cleanup prevents new target admission without discarding a received answer.
- Saved Run configuration, blueprints, comparisons, rescoring, and exports work for external targets.
- External exports describe endpoint invocation only and contain credential placeholders.
- External-only work does not start local discovery or require a native process helper.
- An internal session adapter fixture proves registration, invocation, cleanup, and bounded recovery.
- Existing managed records remain readable and their stored bytes remain unchanged during migration.

## Configuration and recovery usability

- Settings distinguishes subscriptions, saved API keys, and company gateway bearer tokens.
- Supported OpenAI Codex, Anthropic Claude Code, OpenCode, and built-in Bedrock options remain visible independently of local installation.
- Non-streaming Bedrock Converse supports target, researcher, and judge roles without requiring ConverseStream.
- Run drafts survive navigation and reload without sharing mutable drafts between tabs or workspaces.
- Reuse restores research configuration, including researcher, instructions, limits, and authentication references.
- Models and tools refresh automatically when the relevant configuration changes, without replacing manually entered model IDs or selected tools.
- Questions supports search, answer-type and tag filtering, select all, and deselect all.
- Section help uses plain-language explanations and stays within the viewport.
- JSON settings include valid examples and runtime-aligned validation.
- Execution failures remain separate from incorrect answers; all physical attempts and available usage remain inspectable.
- Safe transient failures receive bounded retries through the same admission controls as ordinary work.
- Manual retries preserve original evidence and disclose possible duplicate external actions.
