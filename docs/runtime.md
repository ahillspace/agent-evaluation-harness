# Runtime contracts

The runtime implements `RuntimePort` for the shared application layer.
The CLI and HTTP server never start provider processes directly.

## Run a target

`resolveAgent` validates supported harness settings, freezes public connection settings, and records whether authentication uses a local account or an explicit credential connection.
An explicit model connection must match the selected model provider.
Claude accepts at most one Anthropic or Bedrock model connection.
Ambient API keys are not an implicit fallback.
Exported agent configurations include the resolved settings and credential field placeholders.
Credentials remain behind an independent `SecretStore` contract.
Windows uses Data Protection API for the current account; macOS uses the login Keychain; Linux uses the desktop Secret Service through `secret-tool`.

Codex uses its installed CLI, strict configuration validation, and a replacement instructions file containing the configured system prompt.
Its optional `codeMode` setting defaults to `true` for existing configurations.
Set `codeMode` to `false` to disable Code Mode and use native MCP calls for every tool, including answer submission and researcher evidence retrieval.
The target task uses the typed submission protocol for the selected mode.
Code Mode does not change the selected external MCP tools' full native argument schemas.
Native mode validates the exact model ID against the installed Codex bundled catalog before a Run can launch.
Both modes reject an explicit `reasoningEffort` outside the levels listed for an exact model match.
The runtime checks the effort again before execution, including when resuming a Run after a catalog change.
If the model no longer supports the saved effort, execution stops before the model call and the frozen settings stay unchanged.
Both modes use a private copy of the installed catalog to apply the selected tool interface and suppress host tools.
Code Mode also accepts unbundled provider IDs without adding synthetic models to the catalog.
Before native execution, the runtime records the CLI version, source and transformed catalog hashes, and changed tool settings in a `runtime.configured` event for a target or researcher and a `judge.configured` event for a judge.
If the model is absent from the installed catalog, native mode reports a configuration error.
Update Codex and restart the engine, or use Code Mode.
OpenCode uses an isolated configuration with external plugins disabled.
An OpenCode model variant such as `#high` must match `reasoningEffort` when both are supplied for a new configuration.
Previously frozen configurations continue to use the saved effort when the two differ.
OpenCode reads the system prompt from a private JSON file to preserve whitespace and literal template markers while keeping large prompts out of the process environment.
OpenCode accepts `temperature` and `maxOutputTokens` for OpenAI, Anthropic, OpenRouter and Amazon Bedrock models.
Omit both settings for other local providers.
The built-in Bedrock adapter and OpenCode models starting with `amazon-bedrock/` accept temperatures from 0 to 1.
Claude uses its installed CLI with the same selected-tool and typed-submission contracts.
Claude Code replaces punctuation such as dots with underscores in native tool permissions.
The bridge keeps the original tool IDs, and launch rejects distinct selected names that would produce the same Claude action.
With a Bedrock connection, Claude receives `CLAUDE_CODE_USE_BEDROCK=1`, `AWS_REGION`, the bearer key as `AWS_BEARER_TOKEN_BEDROCK`, and the optional gateway URL as `ANTHROPIC_BEDROCK_BASE_URL`.
The bearer key authenticates directly, so the runtime does not set `CLAUDE_CODE_SKIP_BEDROCK_AUTH` and Claude does not sign requests with AWS credentials.
The model ID is passed to `--model` as saved, so Bedrock model IDs, inference profile IDs, and ARNs reach Claude unchanged.
Claude's `environment` setting adds only documented non-secret variables, validated by the shared settings contract.
Connection and harness variables take precedence over it.
Managed harnesses deny default host tools and expose only the selected MCP tools and `submit_answer`.
The answer helper rejects duplicate JSON field names anywhere in a submission and lets the agent correct the request before sealing an answer.
Answers with more than 998 nested arrays or objects receive corrective feedback with the original request ID before recording.
When a rejected value exceeds 996 levels, the rejection journal retains the error without the nested value so the failed attempt can be saved.
An empty Tableau selection disables the connection bridge.
Selecting only `*` or `tableau.*` grants all tools on that connection.
If the selection also includes named tools, only those exact names are enabled.
OpenCode can rename tools for the model, so the connection bridge checks the original names during discovery and execution.
When MCP tools are selected, Claude runs with only the restricted `Read` tool and the read-only MCP resource helpers `ListMcpResourcesTool`, `ReadMcpResourceTool`, and `ReadMcpResourceDirTool`, so it keeps native resource access and file-backed MCP results without access to unrelated files or sessions.
Without MCP tools, Claude runs with `--tools ""`, which turns off every built-in tool.
When the agent sets `ENABLE_TOOL_SEARCH` to `true`, `auto`, or `auto:N`, Claude also receives the `ToolSearch` built-in, because Claude Code disables tool search without it.
`ToolSearch` is the only built-in that tool search adds and needs no `--allowedTools` entry under `dontAsk`.
It loads definitions of deferred MCP tools, and `dontAsk` still denies calls to any tool outside `--allowedTools`.
Its calls are recorded as ordinary tool activity and count toward `maxTurns`; they cannot record an answer.
The submission server publishes one complete JSON answer and rejects overwrites.
A failed write leaves the slot open for correction.
The server rejects malformed UTF-8 before parsing the request.
Malformed arguments and numbers that overflow or lose precision receive a recorded rejection so the agent can correct its submission.
Use strings for exact decimals and large integers when the format permits them.
The harness can only check the digits it receives from a client.
Bedrock checks the original response before dispatching tool calls.
Each MCP client request can use up to 16,000,000 bytes plus 64 KiB for the envelope.
Larger requests receive a size error with their request ID.
The bridge terminates the transport if a frame grows past twice that limit while being read.
The bridge also checks provider responses for valid UTF-8 and applies the same frame ceiling.
For each supervised MCP session, Bedrock counts earlier replies and the current incomplete frame against the same output limit.
Use string IDs for MCP requests outside the safe integer range.
Discovery and Bedrock reject MCP responses containing duplicate JSON fields or numbers that would lose precision when saved or forwarded.
When a tool selection is active, the bridge checks each catalog page for duplicate fields before filtering its tools.
The Run's output budget applies separately to captured evidence.

`maxTurns` limits tool calls in managed adapters.
Local MCP helpers share one allowance per invocation and reserve each call before dispatch.
The runtime charges built-in tools to that same allowance when the client first reports the call.
Codex and Claude report tool starts, while OpenCode reports its native resource calls at completion.
In Code Mode, Codex omits standalone JavaScript executions from its event stream.
Only reported tool calls and MCP helper operations count toward `maxTurns` in this mode.
The Tools summary flags partial coverage and retains the observed counts.
A repeat submission receives the immutable answer receipt without spending an additional call.
If a repeated Bedrock submission includes a number the harness cannot represent exactly, the tool event preserves the arguments as JSON text in `argumentsJson`.
Claude Code reserves one additional model turn for the final text response after the last allowed tool call.
If the final turn repeats an answer, the runtime verifies the original acknowledgment and matches each repeat call to its immutable receipt before grading the first answer.
The runtime accepts the receipts in one message or in separate messages.
After the original acknowledgment, each user message must contain only repeat receipts, even when the tool budget has room for more calls.
OpenCode reserves one additional text-only step when tools are available because it disables tools on its final step.
Built-in Bedrock makes a single POST per Converse request and accepts only a complete HTTP 200 response.
It checks compressed responses through the end of the stream before using any content.
It allows a final response without tools after the last permitted tool call.
It validates the whole tool batch and the Converse stop reason before dispatch.
Duplicate JSON fields invalidate the response before tool dispatch.
Bedrock keeps unambiguous usage for a rejected message, but repeated fields in the usage report leave the total unknown and prevent further work under a token budget.
If tool arguments contain a configured credential, Bedrock rejects the batch before calling any tool.
If credential filtering would change a Bedrock judge request, the assessment records an error without sending the request.
If redaction changes a Bedrock judge response, the assessment records an error and retains the safe evidence and reported usage.
The output byte limit applies separately to recorded events, each Converse response and retained conversation data, including reasoning blocks and tool results.
Research history includes the earlier turns and researcher prompts, while target and judge prompts are inputs outside the output limit.
When a dispatched request has unknown token usage, Bedrock retains available usage events but leaves the attempt total unknown.
Timeouts cover credential and process admission waits, provider execution, and interruption requests.
Cleanup completes before an invocation settles, even when that takes longer than the requested timeout.

## Own provider processes

Runtime composition selects Windows, macOS, or Linux infrastructure while provider adapters use one shared invocation workflow.
Other operating systems reject live runtime recovery before starting provider work.
The application, evaluator, transport, and protocol tests run independently of native infrastructure.
Native Mac acceptance remains pending until Keychain, provider authentication, and lifecycle checks run on real Macs.

`ProcessSupervisor` coordinates invocation capacity, output limits, deadlines, cancellation, and shutdown through a `ProcessDriver` contract.
The Windows driver sets the Job Object process limit before creating the suspended target inside that job.
Job assignment is part of process creation so stopping the helper cannot leave an unassigned child.
The job contains descendants and terminates them when the owning engine exits.
Windows cleanup verifies that the named job has no active processes before releasing capacity.
The macOS and Linux driver uses an independent watchdog and a retained process-group leader for cooperative, non-detaching providers.
It records ownership before admitting target work and checks process identity before recovery signals.
The watchdog drains both output streams after process group shutdown so delayed readers still receive the final events.
Malformed UTF-8 in protocol output fails the invocation, while valid usage events remain available.
Codex, Claude and OpenCode packets with duplicate control or message fields fail the invocation without authorizing a retry or a judgment.
The transcript preserves the redacted packet as text.
Conflicts confined to metering leave usage unknown while allowing an otherwise valid reply.
Repeated packet types and conflicting OpenCode step starts can hide work, so the harness withholds the invocation total while retaining the individual reports.
Managed process groups do not provide a hard descendant limit or containment of processes that deliberately detach.
Invocation capacity is shared scheduling policy; only Windows enforces a hard per-scope descendant ceiling.
Bedrock reserves capacity for all selected connection bridges and its answer server together.
Targets that need more bridges than the runtime can host are rejected before launch.
Startup reconciles durable scope records before admitting work.
The process state directory must support hard links so each driver can publish a complete initial record without replacing another owner.
Cleanup failures retain capacity and stop further admissions.
If a discovery probe leaves process cleanup unresolved, restart the engine before launching or resuming managed Runs.
External-only Runs remain available when their own runtime has no outstanding cleanup.
Shutdown awaits admitted invocations that have not spawned yet.

Tableau PAT sessions sharing a server and credential serialize across connection aliases.
One invocation cannot open two connections to the same Tableau server with the same token.
Connection probes use the same guard as target invocations.
Independent credentials can run concurrently within invocation capacity.
The runtime starts local MCP processes and does not provide a container execution mode.
Custom MCP launch commands must preserve local process ownership rather than create detached services or containers.
Only bare executable names use PATH lookup.
Relative executable paths resolve from the directory where the engine started.
Windows drive-relative names such as `C:provider.exe` use the engine's working directory on that drive.

## Store connection credentials

Connection records hold opaque references to credentials in the local secret store.
Changing a managed connection's settings requires reentering its credential.
The runtime checks those settings when resolving the agent and again before invocation.
Rotation with unchanged settings keeps the binding usable.
A machine-local registration binds those references to the canonical workspace location.
Registration and Windows encrypted files live under the current user's `.agent-evaluation-harness/credentials` directory.
Mac credentials use the dedicated `com.agent-evaluation-harness.credentials.v1` Keychain service.
Linux credentials use a separate Secret Service namespace and require `secret-tool`, a session D-Bus, and an unlocked credential collection.
Copied or moved workspaces retain public connection settings but require credential entry again.
They cannot read or delete credentials belonging to the source workspace.

Replacement records a cleanup intent before creating a new secret, atomically adopts its reference, and then retires the previous secret.
The runtime finishes reading a selected credential before it can retire that reference.
The resulting snapshot lets the provider continue independently of later edits.
Deletion removes the connection reference before retiring its secret through the same journal.
If retirement fails, the change stays in effect and Settings shows a cleanup warning.
Startup retries unfinished cleanup and leaves the workspace available if the credential store still cannot remove the retired entry.
Restore access and restart to retry cleanup.
An isolated startup migration converts earlier Windows ciphertext records without placing legacy handling in ordinary connection operations.
Importing those earlier records on Mac retains public settings and requires credential entry.

Native credential requests have a 10-second timeout and bounded output.
Credential-bearing input uses standard input, never process arguments.
The Keychain adapter encodes values, limits interactive commands to 4095 bytes, and verifies stored values after writing.
The Linux adapter also encodes values and sends secret writes through standard input.
Denied, locked, missing, or unavailable credentials produce sanitized recovery instructions; plaintext fallback is not supported.
Unlock the platform credential store and grant access when required before retrying a headless operation.

## Inspect models and connections

Claude Code requires version 2.1.248 or newer, and OpenCode requires 2.3.2 or newer.
The runtime checks the selected CLI version when resolving the agent and again before execution, including after Resume.
Codex discovery uses the installed app server's account and model catalog methods.
OpenCode discovery uses its installed model and authentication commands.
A catalog entry does not guarantee that the current account can run that model.
Model credential connections support OpenAI, Anthropic, OpenRouter, and Bedrock API keys.
Testing these connections authenticates a model catalog request and returns the provider's model IDs.
Model catalog requests share a 20-second deadline and a 4 MiB response limit across pages.
Anthropic discovery follows up to 20 continuation IDs on the same endpoint and reports an error if the listing cannot be completed.
OpenCode suggestions must fit the 300-character model ID limit after adding the provider prefix.
OpenCode consumes that prefix, so a gateway model named `openrouter/auto` appears as `openrouter/openrouter/auto`.
Testing Tableau authenticates to the selected site, signs out of the probe session, and discovers the installed MCP tool schemas.
Discovery checks the negotiated MCP version and follows up to 20 continuation cursors.
An empty catalog, repeated cursor or incomplete listing produces a failed tool check even after successful authentication.
No model inference is required for discovery.

## Preserve research and judging boundaries

Research uses one provider conversation ID and rejects a different ID during resume.
The runtime publishes the ID immediately so the application can checkpoint it before interruption.
The researcher reads evidence through a dedicated MCP tool and a temporary authenticated loopback endpoint.
The runtime rejects a researcher decision if credential filtering changed the reply or the decoded decision contains a configured credential.
It preserves reported usage and never launches a candidate from the rejected decision.
The application authorizes each evidence request and audits explicit gold retrieval.
Bedrock tool results omit client-only MCP metadata when the researcher reads saved events and transcripts.
When Bedrock forwards structured tool results, it preserves ordinary data columns, including those named `__proto__` or `_meta`.
The original records and user data fields named `_meta` remain unchanged.
Research conversations persist in the provider's own session storage.

Codex reports cumulative conversation token counters for resumed research.
Research results mark those counters with `usageScope: conversation` so the application counts the latest total once.
When Codex reports zero input and output for a generation or repeats both counters on resume, token usage is unknown and a configured token budget stops further admissions.
Run summaries and budget checks apply the same rule to saved Codex target, judge and researcher generations, preserving reported cost and the original evidence.
If a target failed after a completed provider turn, its usage event distinguishes that generation from a rejected request.
Claude Code reports tokens per turn and cost for the whole conversation.
Run summaries attribute the cost increase to each turn, and spending limits count the cumulative cost once.
OpenCode reports usage for the current turn.
If an OpenCode judge or researcher restarts a JSON reply after reaching a length limit, the runtime uses the most recent complete reply across consecutive continuations.
Tool calls and ordinary step endings break the sequence.
After an explicit output token limit, the runtime accepts a complete replacement judgment or research decision, or joins consecutive fragments of the same JSON response.
When an OpenCode step starts without a matching finish, earlier usage events remain available but the total is unknown for spending limits.
Unavailable token or cost values remain unavailable instead of becoming zero.
The independent judge receives only the supplied question, expected answer, answer, and instructions, with no connection tools.

## Add an adapter

The following requirements describe the existing local harness extension path.
See [external evaluation targets](external-targets.md) for the existing generic HTTP adapter and guidance on adding other remote runtime adapters.

A new harness adds discovery, isolated command construction, event normalization, explicit answer submission, and conversation continuity where supported.
It must run through the existing supervisor and pass the lifecycle and protocol tests.
A new connection provider adds settings validation, public snapshot resolution, credential fields, a connection probe, and MCP environment construction.
The engine must not acquire provider-specific query or authentication logic.
A new platform supplies process ownership and secret storage implementations through runtime composition and passes the shared lifecycle contracts.
Its documented guarantees must distinguish managed cleanup from hard containment and include native crash, recovery, and credential tests.
See [macOS support](macos-support.md) for the portability specification, implementation plan, and acceptance evidence.

## Token accounting and presentation

Provider normalization preserves inclusive input and generated output for immutable evidence and spending limits.
Codex already includes cached input in its input total.
If Codex cache reads and writes together exceed that total, the run keeps the inclusive count and omits the conflicting breakdown.
Claude and OpenCode require adding their disjoint cache components to obtain inclusive input.
An incomplete Claude result retains each verified count and charge.
For example, a missing output count leaves a reported cost available for a cost limit, while a token limit stops further admissions.
The recorded cached count means reused input, not cache writes.
The app shows **Input** as all prompt tokens and lists new input, cache writes, and cache reads separately without merging them.
The runtime normalizes historical usage events through a pure method that starts no provider process.
The app accepts recovered breakdowns only when inclusive input and output match sealed usage exactly.
Usage recovery uses bounded usage-event queries rather than full transcripts.
The run metric catalog reads each settled transcript once through `summarizeActivity` and caches the projected activity.
Unknown or inconsistent breakdowns remain unreported.

Providers or historical records without a recorded cache breakdown keep their cache classes unreported.
Bedrock accepts input and output counts alone.
When a gateway reports nonzero cache reads or writes, it must supply a total that confirms whether input already includes the cache counts.
The runtime counts each class once and rejects inconsistent usage before tool dispatch.
It retains verified usage even when the assistant response is invalid.
