# Independent judges

Deterministic grading remains the default assessment.
Each Run supports named deterministic, LLM, Jev, and human assessment passes over its saved answers.
Human review derives a new pass and preserves every untouched judgment.
Enabling a judge does not replace the deterministic score or change the reference answer.

## Configure Jev

Add a TypeSafe connection in Settings and save its API key in the encrypted local credential store.
Select Jev in Run setup and choose a published judging profile for the question bank.
Each profile defines editable instructions and criteria for comparing the submitted answer with the answer key.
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
The saved request history retains both attempts; an ambiguous transport failure does not trigger this retry.
Selecting another judge preserves the original evidence.
The adapter also applies a separate 2 MiB request limit to bound local memory use.
This byte limit does not estimate the provider's token count.

## Interpret results

Jev returns predefined labels, probabilities, and confidence.
It does not generate a written explanation.
The interface displays the classifications and the instructions that produced them without inventing explanatory prose.
A configured confidence threshold can mark a result as needing review without withholding its grade.
Confidence is a summary of the probability distribution, not a guarantee of correctness.

Low answer confidence adds a review warning while the returned acceptable or incorrect classification still counts toward accuracy and coverage.
Historical insufficient-evidence classifications remain unjudged; new requests offer only the two answer grades.
The reference is the answer key for this comparison; reviewing or correcting that key is a separate bank-authoring action.
Historical evidence-support and reference-quality warnings remain visible with their saved classifications.
Provider and capacity errors remain distinct from incorrect answers.

## Judge saved answers

Open a saved Run and add a named assessment using answer rules, an LLM judge, or Jev.
Select the evaluator or judging configuration and save the assessment.
The engine freezes its configuration and references, assesses the sealed answers, and saves the pass automatically.
New passes preserve earlier judgments and never rerun the target agent.
The saved score selector reopens any pass and remembers your selection for that Run.

Closing a dialog or browser does not cancel work already admitted by the engine.
The engine records progress and saves each judgment before continuing.
If the engine stops, restart marks the unfinished pass interrupted without silently repeating provider calls.
Retry creates a new pass, carries completed judgments forward, and retries only failed or unfinished judgments with saved answers.
Failed target executions need an execution retry, and a completed historical judge abstention remains an abstention.

Human review starts from any saved pass and saves a named derived pass.
Untouched judgments carry forward, and edits retain the reviewer, note, previous judgment, and review time.
Questions without a sealed answer accept notes or explicit exclusions but cannot receive a correctness verdict.

Accuracy is correct answers divided by completed judgments with a correctness verdict.
Pending questions, execution failures, and judge errors do not count as incorrect judgments.
The interface shows answered, judged, unjudged, failed, and excluded coverage separately.
Research selection separately uses correct answers divided by fixed eligible slots and requires coverage that matches or exceeds the baseline.
This research objective prevents failed answers and judge errors from improving candidate selection by shrinking its denominator.
Comparisons use the selected passes and disclose differences in their effective evaluation bases.

A deliberate pass read or export contains frozen references and available request, response, error, usage, and evidence-hash records.
Jev records include the provider request and response; LLM records include the semantic request passed to its runtime and the returned verdict.
Earlier records can lack request data that was not recorded at execution time.
Large evidence payloads stay out of observation and Results summaries.

## Read progress and usage

Runs open on **Questions**, with **Summary**, optional **Research**, and **Configuration** available beside it.
The shared score strip shows all saved scores and their judgment coverage.
Usage keeps target, researcher, and judge totals separate.
Reported subtotals remain visible while other calls are pending or have unreported usage.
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
