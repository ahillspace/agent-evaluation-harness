# Reliable answer evaluation

## Decision

Deterministic comparison remains the default.
Explicit policies describe acceptable equivalence; optional LLM and Jev judgments remain independent.
Reference defects receive review dispositions or corrected revisions, rather than automatic passing grades.
The CLI and browser use the same engine contracts.

## Evidence and failure families

The six-run campaign contains 120 question slots, 115 completed answers, and five execution failures.
The assistant source audit identifies 28 representation false negatives and ten question or reference defects across historical cohorts.
These counts describe the campaign, not the accuracy of the revised evaluator.
No assistant label represents a human review.

| Failure family                     | Plausible alternatives                         | Chosen treatment                                                                  |
| ---------------------------------- | ---------------------------------------------- | --------------------------------------------------------------------------------- |
| Hidden column names                | Guess names; match by values; publish names    | Public structural formats and reviewed aliases.                                   |
| Equivalent containers              | Recursive extraction; declared paths           | Explicit JSON Pointer extraction and existing lossless table decoding.            |
| Scalar versus one-item list        | Accept every list; require one representation  | Public scalar formats and opt-in singleton unwrapping.                            |
| Display rounding                   | Global fuzzy tolerance; declared precision     | Exact decimal arithmetic with explicit decimal places and column rules.           |
| Equal ranking keys                 | Ignore all order; require original order       | Duplicate-preserving comparison within declared tied groups.                      |
| Top-k cutoff ties                  | Accept matching scores; enumerate alternatives | Require a declared complete reference pool and explicit ranking keys.             |
| Calendar dates versus timestamps   | Truncate all timestamps; exact strings         | Explicit calendar-date or instant semantics with strict parsing.                  |
| Full names versus separate fields  | Heuristic splitting; declared structure        | Publish required fields; use custom evaluation for explicit semantic composition. |
| Extra explanatory fields           | Ignore all extras; exact coverage              | Keep exact coverage; use an explicit extraction path for a selected answer.       |
| Unrequested reference fields       | Require hidden columns; infer intent           | Publish requirements and revise references that misstate the question.            |
| Incorrect reference scope          | Broaden matching; trust reference              | Correct the reference revision or mark it for review.                             |
| Incorrect reference joins          | Judge overrides; reference validation alone    | Require independent evidence, then correction or review.                          |
| Nullability inferred from examples | Mirror observed rows; admit null structure     | Derived formats permit nulls; value comparison still distinguishes null.          |
| Judge overtrusts references        | Replace deterministic score; majority voting   | Fallible-reference instructions, abstention, independent scores, and calibration. |

Execution errors and malformed submissions remain separate from good-answer false failures.
Correct reasoning does not repair an incorrect final submitted value.

## Research basis

Braintrust recommends field-specific comparison rules and distinguishes omissions, invented values, and ambiguous sources.
Its scorers support custom logic, versioning, and saved-example testing.
[Field evaluation guidance](https://www.braintrust.dev/articles/how-to-score-individual-fields-in-llm-document-extraction), [scorer documentation](https://www.braintrust.dev/docs/evaluate/write-scorers).

LangSmith calibrates evaluators against labeled examples and examines disagreement.
It recommends diverse positive and negative labels, then additional examples to reduce overfitting.
Saved experiments can receive additional evaluators without rerunning targets.
[Evaluator alignment](https://docs.langchain.com/langsmith/improve-judge-evaluator-feedback), [saved-experiment evaluation](https://docs.langchain.com/langsmith/evaluate-existing-experiment).

Promptfoo separates exact, structural, custom-code, and model-based assertions and supports explicit input transformations.
This supports declared normalization rather than implicit fuzzy matching.
[Assertions reference](https://www.promptfoo.dev/docs/configuration/expected-outputs/).

Inspect distinguishes incorrect model responses, scoring errors, and unscored results.
Unscored results retain explanations and remain outside metric denominators, with coverage reported separately.
[Scoring policy](https://inspect.aisi.org.uk/scoring-policy.html).

The Spider test-suite evaluator preserves duplicate multiplicity when comparing unordered query results.
Its ordering heuristic does not resolve an underspecified top-k reference.
[Primary evaluator source](https://raw.githubusercontent.com/taoyds/test-suite-sql-eval/master/exec_eval.py).

These sources support the design; they do not establish that automatic grading can detect every incorrect reference.

## Comparison rules

Settings belong to a published evaluator revision, with optional question overrides.
Unknown evaluator-setting fields and incompatible policies fail validation instead of silently changing meaning.
Historical reference envelopes can contain ignored `tolerance` or `allow_column_permutation` metadata.
The editor warns about these fields; move their intended rules into evaluator settings explicitly.
Existing reference metadata is not automatically translated into an active comparison policy.
Typed reference validation checks structure, values, declared columns, aliases, and applicable policies.
Reference syntax validation cannot prove that a source query answers the question.

Decimal comparison preserves numeric strings without binary floating-point conversion.
Decimal-place comparison rounds half boundaries away from zero and takes precedence over tolerance for that value.
Auto and Numeric modes report the number of decimal places used for rounding when comparing a numeric scalar.
Preview compares the entire verdict, including its explanation.
Without rounding, Auto describes tolerances for typed numeric references and uses match or mismatch wording for plain numbers.
Numeric mode uses match or mismatch wording for both reference forms when rounding is off.
Use column rules for mixed currency, identifiers, and counts.
Secondary sort keys apply only when the preceding keys tie at source precision.
For example, scores of 12.344 and 12.341 retain their descending order even if both display as 12.34.

Calendar-date comparison preserves the written date and intentionally ignores valid time components.
Instant comparison requires a known timezone offset and preserves fractional-second precision.
Neither policy infers locale-specific dates or repairs invalid calendar values.
When a submission includes column declarations, a temporal rule accepts string, date or datetime columns.

An answer path selects one explicit location in the submitted JSON value.
When a path selects a cell inside a valid public table, the table format applies to the submitted rows.
When it selects a table from an external wrapper, the format applies to the selected table.
Singleton unwrapping removes one array layer only when exactly one item exists.
It does not search prose, discover wrapper names, or remove extra items.
Compatible comparison preserves a matching literal string or alias before interpreting it as a one-cell result.
It decodes JSON text only when all numbers retain their precision and each object has unique field names.

Unordered comparison preserves duplicate counts by default.
With `duplicateRows` set to `distinct`, the explanation reports that each distinct row is counted once.
When all reference rows in a group are equivalent, each submitted row is checked once against an unused reference row, regardless of column order or relative tolerances.
Within a group of otherwise equal rows, a single varying numeric column with fixed absolute tolerance is matched in numeric order.
Equivalent numeric representations such as `1` and `"1.0"` count as the same source value when identifying which columns vary.
At a partial top-k tie, each submitted value takes the earliest compatible unused candidate.
With distinct rows and an explicit sort or top-k policy, the highest-ranked representative of each distinct row is retained.
Text sorts by Unicode code point unless you select a language collation.
The runtime must support the requested locale so that a change of system language cannot change the ordering.
Ordered tables permit permutations only inside equal reference ranking groups.
Enter ordering keys as comma-separated names, or use a JSON array such as `["sales, net", "region"]` to preserve commas and spaces within column names.
Top-k comparison requires every higher-ranked row and accepts boundary members only from the complete pool.
The pool declaration is an author assertion; the engine cannot infer completeness from the supplied rows.
Missing hidden ranking keys require a richer reviewed reference or custom evaluator.

## Public requirements and private evidence

Targets receive public question text, context, and structural answer formats.
Typed tables require a table format with the declared column names and types, even with zero rows.
If a submitted table includes column declarations, each supplied `nullable` flag must be a boolean.
The public answer format determines whether a null cell is allowed.
Typed scalars expose their value type.
Numeric references accept the string `"integer"` or `"decimal"` for `value_type` and default to decimal when omitted.
The separate `empty_table` reference state exposes a generic list format and keeps the expected row count private.
Null references do not expose a forced-null format.
Expected values, candidate-pool rows, result counts, and private evaluator rules remain unavailable to the target.
Public nullability does not turn null into an acceptable substitute for a known value.

Managed launch checks that the public format permits the configured answer path and that selection or singleton unwrapping can still produce the required answer shape.
For example, a custom evaluator can inspect an integer cell, but Exact comparison cannot match that cell to the full reference table.
When a string list uses `answerPath: "/0"`, the selected string must contain the full result array encoded as JSON.
For example, submit `["[\"East\",\"West\"]"]` to select the list `["East","West"]` with compatible JSON comparison.
Text compares the encoded spelling, so use compact JSON with no whitespace outside strings and sort each object's keys in ascending UTF-16 code unit order.
A space after the comma changes the Text grade even with whitespace normalization enabled.
Compatible Auto and JSON comparison decode the array and accept that space.
Managed prompts describe the extra encoding and any singleton unwrapping without revealing the reference length.
For a nested selection inside a JSON list, put the exact JSON Pointer in double quotes in the public question, context or evaluation guidance before managed launch.
For example, write `Place the complete result array at "/0/east".`
A submitted datetime uses a T separator, a known offset such as Z or +00:00 and at most nine fractional digits.
Exact and JSON comparison preserve the spelling of strings.
Text comparison also preserves punctuation, even when configured to trim spaces around a scalar.
For example, the integer submission format accepts `42` and `"42"`, but it rejects `"42.0"`.
When a bank is published or revised, a typed integer reference can retain a spelling such as `"42.0"` or `"4.2e1"` if the public format can represent its exact numeric value.
With an integer reference of `"42.0"`, managed launch rejects Exact, JSON and Text comparison.
Choose Auto or numeric comparison to accept `42` for that reference.
External targets can return a wrapper for explicit extraction before grading.

## Custom evaluators

Custom code receives `input.expected` and `input.answer` and returns an object with a boolean `verdict`, an optional string `explanation`, and optional JSON `details`.
Custom code cannot inspect internal agent activity, even when the run recorded it.
Choose **Answer evidence** for external targets.
Questions marked for reference review stay unscorable regardless of their evidence requirements.
Use dates supplied in the input so the same saved answer can be graded again.
The evaluator reports an error for `Date.now()`, `Date()`, `new Date()` without arguments, and `Math.random()`.
Use ISO dates such as `2024-06-01` or ISO date-times with a `T` separator and an explicit offset such as `2024-06-01T12:00:00-04:00`.
The evaluator applies the offset before checking whether the resulting instant fits the JavaScript Date range.
The evaluator also accepts dates produced by `toUTCString()`.
An out-of-range ISO calendar date such as `2024-01-00` produces `NaN` from `Date.parse` and an invalid date from `new Date`.
It rejects legacy formats such as `01-Jan-2024` that can depend on the host time zone.
Use `Date.UTC(...)` for date components, `getUTCHours()` for hours and `toISOString()` for display.
Constructing, reading, changing or formatting dates in the host time zone produces an evaluator error.
Previously recorded judgments stay unchanged.

## Configure policies

The following settings illustrate independent question overrides.
Replace question and column names with names from the bank.

```json
{
  "questionOverrides": {
    "amount": { "decimalPlaces": 2 },
    "dates": {
      "columnRules": { "hired_at": { "dateComparison": "calendar_date" } }
    },
    "wrapped": { "answerPath": "/data/rows" },
    "one_name": { "unwrapSingleton": true },
    "disputed": {
      "referenceDisposition": "needs_review",
      "referenceNote": "The source scope has not been verified."
    },
    "ranking": {
      "topK": {
        "count": 10,
        "orderBy": [{ "column": "total", "direction": "desc" }],
        "referenceComplete": true
      }
    }
  },
  "calibrationExamples": [
    {
      "id": "currency-accepted",
      "questionId": "amount",
      "answer": 12.34,
      "expectedStatus": "correct"
    },
    {
      "id": "currency-wrong-cent",
      "questionId": "amount",
      "answer": 12.35,
      "expectedStatus": "incorrect"
    }
  ]
}
```

The currency examples assume the amount reference rounds to 12.34.
The ranking reference contains the full typed table of eligible candidates, not only the original top ten.
Every requested column remains part of row comparison.

## Calibrate, publish, and rescore

Calibration evaluates known answers against expected verdicts without calling a target model.
Include both accepted equivalents and nearby wrong answers for each policy.
Calibration checks examples against the published answer format using the same rules as saved answer-only evidence.
The report records the actual reference revision used.
Creating a bank checks the initial evaluator against its new questions.
Calibration, publication and activation check the syntax of each applicable custom grader, including overrides without examples.
Revising a bank repeats this check because a new question can inherit a default grader that no previous question used.
Before calling a target, launch checks the graders for the selected questions on the requested bank revision, even when that revision predates the evaluator.
A linked retry checks only the failed slots selected for retry against the original frozen evaluator.
Saved deterministic scoring, retries and first publication check the custom graders that apply to the captured answers.
Custom evaluator output and thrown diagnostics are limited to 64,000 UTF-8 bytes, including text after embedded zero bytes.
If reading or serializing a diagnostic throws, the evaluator reports that second exception under the same limit.
If the second exception also fails to serialize, it reports the serialization failure.
The syntax check compiles the code without running it, so a grader can still fail on a particular answer.
Publishing a draft checks the latest bank revision and rejects disagreements.
Activation checks policy compatibility with the latest bank.
An empty calibration collection provides no evidence of evaluator accuracy.

The editor opens the most recently saved unpublished draft, or the active evaluator when there are no drafts.
New saves record their order within the bank even when their timestamps match.
Older drafts without a saved order remain available in timestamp order.
Activating another revision updates an untouched form and preserves selected drafts and unsaved edits.
Under **Advanced table and question rules**, edit **Column aliases** to change the bank-wide mapping or clear the field to remove it.
Question-specific alias mappings replace the bank-wide mapping for those questions.
Use the draft selector to switch saved drafts and the run picker to page through older runs.
Preview accepts up to 100 selected runs across pages.
Editing the inputs hides results from earlier checks.

For concurrent CLI edits, pass the draft's `version` as `expectedVersion` when updating it with `evaluators.draft`.
Use the version returned by that save for `evaluators.calibrate`, `evaluators.preview`, or `evaluators.publish`.
For older drafts without a version, use zero.
If a version conflicts, preserve your edits and read the latest draft with `banks.get` before reconciling changes.
Publication records `publishedRevisionId` on the draft and advances its version.

The browser exposes these operations under deterministic grading and saved-answer rescoring.
The CLI accepts the same JSON payloads:

```sh
node dist/cli.js evaluators.calibrate --file calibration-request.json
node dist/cli.js evaluators.preview --file preview-request.json
node dist/cli.js evaluators.publish --file publish-request.json
node dist/cli.js runs.rescore --file rescore-request.json
```

A corrected-reference rescore request contains:

```json
{
  "runId": "run_REPLACE",
  "evaluatorRevisionId": "evaluator_REPLACE",
  "bankRevisionId": "bankrev_CORRECTED",
  "publish": true
}
```

Omitting the bank revision preserves the run's frozen references.
Corrected references must belong to the same bank and preserve each evaluated question's ID, text, context, tags, public answer format and authored grading guidance.
Corrections must also preserve the table ordering rules shown at launch.
Saved scoring checks that the selected comparison rules work with the chosen references before creating a score.
For managed answers, deterministic scoring also checks that the frozen submission format can express the required result.
A failed-question retry checks only its selected slots, even though its manifest preserves the full original question set.
A published score covers the answers available when rescoring began.
Retrying an older score also uses only the answers it captured, even if the original display counted later answers as pending.
Later answers require a new score.
Rescoring creates another score set with reference provenance and leaves target evidence and original assessments unchanged.
An original LLM judge remains labeled as original when displayed beside a later deterministic rescore.

## Interpret coverage and limitations

An explicit reference-review disposition produces an unscorable result with a reason.
Unscorable answers stay visible and outside scored accuracy.
Scored-answer counts, exclusions, execution failures, and unavailable evaluations remain distinct.
LLM abstention displays no verdict and does not become a deterministic pass or failure.

The evaluator does not automatically repair references, verify arbitrary joins, infer complete ranking pools, or resolve semantic identity from similar names.
Optional judges can disagree or abstain; their confidence does not prove correctness.
Repeated calibration against only known failures can overfit, so retain negative controls and independent examples.
