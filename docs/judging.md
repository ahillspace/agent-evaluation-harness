# Independent judges

Deterministic grading remains the default assessment.
Each Run supports named deterministic, LLM, Jev, and human assessment passes over its saved answers.
Human review derives a new pass and preserves every untouched judgment.
Enabling a judge does not replace the deterministic score or change the reference answer.

## Configure an LLM judge

The judge receives the question, reference and submitted answer without an activity trace.
Setup and saved scoring use the judge instructions as the system prompt unless the saved judge has a separate prompt.
For new launches and saved scoring, the built-in target prompt counts as the default and the judge uses its grading instructions instead.
When you reuse a run with the old built-in target prompt, both forms submit your edited judge instructions as the system prompt.
Both forms display and preserve a separate custom prompt when you edit the instructions.
For an external target, select **Answer evidence only** or set `evidenceRequirement` to `answer` when you supply custom judge instructions or a separate system prompt.
The built-in instructions need no declaration when the system prompt uses its default or mirrors those instructions.
Comparisons use the effective evidence requirement, so explicitly declaring the same answer requirement leaves scores comparable.
If a native judge emits malformed JSON or a non-object packet, the harness records an error because a later verdict may have been lost.
The judge returns `true` for correct, `false` for incorrect or `null` to abstain.
The harness rejects repeated field names within the same JSON object in judge responses and researcher decisions.

## Configure Jev

Add a TypeSafe connection in Settings and save its API key in the encrypted local credential store.
Select Jev in Run setup and choose a published judging profile for the question bank.
Each profile defines editable instructions and criteria for comparing the submitted answer with the answer key.
New profiles use the same answer comparison defaults in the browser and CLI.
Question overrides must name a question in a current or earlier revision of the same bank.
In the profile editor, enter each question ID once and remove duplicate fields before publishing.
Each override replaces only the fields it specifies.
Selecting a profile for a run leaves the bank's active profile unchanged.
Each completed comparison returns acceptable or incorrect, producing a correct or incorrect answer grade.
The grading rules define permitted equivalents, numeric tolerances, ordering, duplicate rows, and answer representation.

A run freezes its selected profile and public connection configuration.
Publishing a different profile affects future selections and does not rewrite saved runs.
Pin a versioned model to compare results under the same model version.
The initial integration uses `jev-1.13.0`.

## Understand the evidence

Jev receives only the original question, reference answer, grading rules, and submitted answer.
The evidence builder verifies the sealed attempt before extracting the comparison input.
Tool calls, provider transcripts, the target's system prompt, and its final prose are not sent to Jev.
Prior judge verdicts and deterministic pass or fail labels are excluded from the decision input.
Credentials are excluded from the payload and its saved provenance.

The Run retains its complete recorded messages and tool activity for inspection.
Historical Jev assessments retain their original requests and classifications, including evidence-support and reference-quality checks that were previously requested.
New assessments request only answer correctness, without inventing results for those historical checks.

The published TypeSafe limit is 32,000 tokens for the state plus the longest question and 64,000 tokens for the whole request.
An explicit provider token-limit rejection receives one retry of the same comparison with larger context enabled.
If that retry still exceeds capacity, the assessment records a capacity error instead of truncating the comparison or inventing a grade.
The engine saves redacted responses and their reported usage before waiting to retry.
Original research comparisons check the remaining budget at each HTTP admission, including after any retry delay.
Restart during a retry delay preserves completed charges without adding a charge for the unsent retry.
If the only responses were overload or token-limit rejections without reported usage, the comparison records zero spend.
Usage stays unknown when an outstanding request has no receipt.
An ambiguous transport failure or invalid UTF-8 stops the comparison without another automatic request.
Selecting another judge preserves the original evidence.
The adapter also applies a separate 2 MiB request limit to bound local memory use.
This byte limit does not estimate the provider's token count.
Comparisons rejected locally remain available for inspection and count as zero calls and zero spend.

## Interpret results

Jev returns predefined labels, probabilities, and confidence.
It does not generate a written explanation.
The interface displays the classifications and the instructions that produced them without inventing explanatory prose.
A configured confidence threshold can mark a result as needing review without withholding its grade.
Confidence is a summary of the probability distribution, not a guarantee of correctness.

Low answer confidence adds a review warning while the returned acceptable or incorrect classification still counts toward accuracy and coverage.
In Questions, **Needs attention** includes flagged answers for the selected score, even when they were graded correct.
Expand **Other Jev assessments for this attempt** to inspect previews and saved classifications separately from the selected score.
Historical insufficient-evidence classifications remain unjudged; new requests offer only the two answer grades.
The reference is the answer key for this comparison; reviewing or correcting that key is a separate bank-authoring action.
Historical evidence-support and reference-quality warnings remain visible with their saved classifications.
For HTTP 422 responses, capacity errors require a size or token limit diagnostic.
The judge checks which part of the request each limit applies to, including when a provider lists several validation errors.
A limit after a comma still applies to the preceding field unless the provider names a new subject.
An exceeded context window, token count limit or complete input size limit counts as a capacity diagnostic.
A field length error remains a request validation error even when the provider includes a token count or measures that field in tokens.
A validation path that identifies a nested field or list item applies only to that field or item.
Only a recognized provider rejection code on the response itself or its direct error or detail object triggers a larger-context retry.
A code in a list of validation errors can explain a capacity failure without triggering a retry.
Usage fields alone do not change a request validation error into a capacity error.
Provider and capacity errors remain distinct from incorrect answers.

## Judge saved answers

Open a saved Run and add a named assessment using answer rules, an LLM judge, or Jev.
Select the evaluator or judging configuration and save the assessment.
The browser starts with the run's original evaluator.
The selected evaluator determines exclusions for all three methods and supplies comparison rules for deterministic and Jev grading.
The engine freezes its configuration and references, assesses the sealed answers, and saves the pass automatically.
New passes preserve earlier judgments and never rerun the target agent.
The saved score selector reopens any pass and remembers your selection for that Run.
An assessment or retry becomes the selected score when it finishes unless you picked a different score or started another assessment in the meantime.
For `runs.assess` with `source` set to `llm`, a supplied judge defaults to enabled.
An explicitly disabled judge is rejected before any model call.
Saved Jev assessments, previews and retries use the Run timeout even after the original research session ends.
A Jev response with duplicate JSON names is preserved as redacted text and rejected without retry.
Its verdict and usage remain unknown.

Closing a dialog or browser does not cancel work already admitted by the engine.
If the browser cannot confirm a saved score or a retry, submit the same request again in the same tab to recover the pass.
If you retry an unconfirmed request after an upgrade in the same tab, Setup and saved scoring recognize the earlier judge prompt format and reuse the matching request.
Changing the scoring inputs or starting again after confirmation creates a new pass and can incur additional charges.
The engine records progress and saves each judgment before continuing.
If the engine stops, restart marks the unfinished pass interrupted without silently repeating provider calls.
Retry creates a new pass, carries completed judgments forward, and retries only failed or unfinished judgments with saved answers.
Failed target executions need an execution retry, and a completed historical judge abstention remains an abstention.
Recovery fills pending judgments and preserves grades withheld by older Jev review rules.
Use `runs.reproject-jev` to apply current grading rules to the recorded classifications in a new pass.
If a finding captured a pending LLM or Jev judgment, check the original assessment after it settles and retry any failures there.

Human review starts from any saved pass and saves a named derived pass.
Untouched judgments carry forward, and edits retain the reviewer, note, previous judgment, and review time.
Give a reason or note for every edit.
You can add a note or exclude a question without a sealed answer.
You can also mark a failed execution incorrect with a reason, while preserving the failed attempt and its error.
Only an answer sealed in the selected assessment can be marked correct.
Pending and active executions cannot receive a correctness verdict.

Accuracy is correct answers divided by completed judgments with a correctness verdict.
Pending questions, execution failures, and judge errors do not count as incorrect judgments.
The interface shows answered, judged, unjudged, failed, and excluded coverage separately.
Research selection separately uses correct answers divided by fixed eligible slots and requires coverage that matches or exceeds the baseline.
This research objective prevents failed answers and judge errors from improving candidate selection by shrinking its denominator.
Comparisons use the selected passes and disclose differences in their effective evaluation bases.

A deliberate pass read or export contains frozen references and available request, response, error, usage, and evidence-hash records.
Jev records include the provider request, recorded HTTP attempts, context window and available usage reports.
When a retry stops before a response arrives, earlier responses remain visible and missing usage stays unknown.
LLM records include the semantic request passed to the runtime, the evidence scope and the returned verdict.
If a response fails validation, the score keeps the error, available redacted response evidence and any provider-reported usage.
Reference exclusions skip both original and saved model calls, including single-answer Jev previews.
Jev previews use the Run's frozen evaluator.
Before starting a saved Jev score or retry, the harness checks that the grading rules apply to each answer key it will use.
Earlier records can lack request data that was not recorded at execution time.
Large evidence payloads stay out of observation and Results summaries.

## Read progress and usage

Runs open on **Questions**, with **Summary**, optional **Research**, and **Configuration** available beside it.
The shared score strip shows all saved scores and their judgment coverage.
Usage keeps target, researcher, and judge totals separate.
Reported subtotals remain visible while other calls are pending or have unreported usage.
If Jev reports incomplete or invalid usage, Summary shows the known token counts and research treats the incomplete total as unknown.
Jev cost is available only when every response contributing tokens identifies a model with a configured price.
For older assessments, Summary and research budgets recalculate totals from saved HTTP usage when available.
The original request, response and recorded totals remain unchanged.
**Input** counts every prompt token, **Output** counts generated tokens, and **Cache read** counts input served from the provider cache.
The same inclusive input is used for evidence and budget accounting.
Older target evidence can recover its cache breakdown from matching provider usage records.
When the breakdown is unavailable, cache read remains unreported.

## Architecture

The application layer builds evidence, freezes profiles, applies result policy, and owns named assessment creation and derivation.
The runtime classifier port resolves credentials and performs the bounded HTTP request.
The TypeSafe adapter translates the shared judging input into the provider's request format and validates its response.
The browser and CLI use the same application operations.
The target harness has no access to the judge's reference answer or credentials.

## Verification priorities

Use recorded fixtures to check rounding, tied rankings, duplicate rows, answer representation, ambiguous comparisons, and instructions embedded in compared values.
Exercise malformed responses, authentication errors, rate limits, oversized answers or references, timeout, and cancellation.
Verify that tool-call and system-prompt sentinels never reach the Jev request and that historical three-check assessments remain readable.
Verify that reopening and exporting saved passes makes no provider call and that reassessment makes no target call.
Include judge usage in research spending checks.
Never use Astra models for test or validation runs.

## Provider references

- [TypeSafe HTTP API](https://docs.typesafe.ai/api)
- [Model versions and limits](https://docs.typesafe.ai/models)
- [Confidence](https://docs.typesafe.ai/confidence)
- [Known model limitations](https://docs.typesafe.ai/model-jaggedness/jev-1.13)
