# Per-question grading validation

Read current contracts and use production grading functions rather than implementing an approximate comparator.
Relevant sources are `src/contracts.ts`, `src/contracts/answer-format.ts`, `src/contracts/evaluation-guidance.ts`, `src/evaluation/scoring.ts`, `src/evaluation/typed-answers.ts`, `src/application/calibration.ts`, and `docs/evaluator-design.md`.
Paths are relative to the repository root.
Recheck discovery and implementation when these contracts change.

## Public answer shape

Public fields are `id`, `text`, `tags`, `context`, `answerFormat`, and `evaluationGuidance`.
Only `expected` is private among the question fields.
Private review evidence belongs outside the question payload.
Use ordinary output names, not field names that encode a calculation plan or answer.

Declare the output shape explicitly for a new candidate:

```json
{
  "type": "table",
  "columns": [
    { "name": "product", "type": "string", "nullable": false },
    { "name": "growth_percent", "type": "decimal", "nullable": false }
  ]
}
```

Live table submissions are arrays of row objects with exactly the declared fields.
Do not require unrequested intermediates simply because they appear in the author query.
Scalars use `type: "scalar"` with `valueType`; lists use `type: "list"` with `itemType`.
Supported value types are string, integer, decimal, boolean, date, and datetime; list items can also be JSON.
Numeric strings preserve decimal precision and integers beyond JavaScript's safe integer range.
Verify that the chosen reference comparator accepts the numeric strings allowed by the public schema.
Auto compares numeric strings and numbers by value for lists declared with `itemType: "integer"` or `itemType: "decimal"`.
Untyped JSON arrays and the JSON and Exact comparison modes distinguish numbers from strings.
Test numeric, string, and mixed representations before freezing the format.
Do not add an extra business value merely to make a comparator work, and do not change a frozen run's format retrospectively.
Do not expose actual result length, forced null/empty output, candidate-pool rows, or expected values in a format or example.
Specify period identifier encodings publicly: an integer column called `month` does not distinguish a month number from a year-month code.
Prefer an unambiguous column name and a short shared output convention, or an explicitly labeled calendar-date format.
Include plausible alternate identifiers in controls and separate a semantically equivalent identifier from a wrong period or value.

## Select narrow, explicit acceptance policies

| Issue                       | Current policy                                                                      | Required checks                                                                                                                                                                                        |
| --------------------------- | ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Numeric precision           | `absoluteTolerance`, `relativeTolerance`, `decimalPlaces`, per-column `columnRules` | Counts and identities remain exact; money/ratios use justified precision. Decimal places override tolerance for that value and round halves away from zero. Test boundary values and wrong scale/sign. |
| Percentage representation   | Public units and output names                                                       | Distinguish 12.5 percent from 0.125, and percent change from percentage-point change. Do not accept both scales indiscriminately.                                                                      |
| Row order                   | `tableOrder`, `orderBy`, or `sortOrder`                                             | Ignore row order if not required. If ranking/order matters, make that public. Do not impose source-return order.                                                                                       |
| Tied ranks                  | Typed reference ordering or `topK`                                                  | Equal ranks can permute; boundary alternatives require a complete private eligible pool and explicit nonnull ranking keys with `referenceComplete: true`. The engine cannot prove pool completeness.   |
| Duplicate rows              | `duplicateRows: "preserve"` or `"distinct"`                                         | Match the requested grain; do not discard multiplicity to hide a join error.                                                                                                                           |
| Field names/arrangement     | Public format, `columnAliases`, `allowColumnPermutation`                            | Aliases must be reviewed, unique, and semantically identical. These policies do not excuse missing/extra required values and may not pass the live canonical submission schema.                        |
| Dates                       | `dateComparison: "calendar_date"` or `"instant"`, per-column rules for tables       | Choose written calendar date versus a timezone-qualified instant deliberately; test endpoints and offsets when relevant.                                                                               |
| Wrappers/scalars            | `answerPath`, `unwrapSingleton`, `representationPolicy`                             | Use only declared, tested transformations. Do not search prose or unknown wrappers for a passing value.                                                                                                |
| Unresolved source/reference | `referenceDisposition: "needs_review"` and `referenceNote`                          | Keep unscorable while unresolved; never turn uncertainty into automatic correctness.                                                                                                                   |

Use full-precision values to establish rankings and cutoff ties, even when displayed values are rounded.
Treat identifiers according to source identity rules rather than ordinary prose normalization.
If codes differing only by letter case are distinct source members, test that swapping them fails and preserve that distinction in the relevant question or column policy.
Distinguish rank assignment from returned row order, make the public requirement consistent with the policy, and test a reversed row sequence accordingly.
For source money with a known decimal scale, establish exact decimal values at that scale before aggregation rather than converting a binary floating-point sum into a supposedly exact decimal string.
When eligibility or rank depends on a numerical cutoff, apply the public rule to ordinary unrounded Tableau MCP aggregates and to the exact source calculation.
Compare cohort membership, ranks at the cutoff, and the final answer before freezing the question, even when all displayed totals agree.
When shared instructions permit higher precision than a per-question comparator, test correctly rounded answers at both precisions against the independently calculated, unrounded value.
Rounding an already rounded answer again can cross a midpoint and reject a legitimate result; keep source precision in the reference and center any justified tolerance on that source value.
Test half-cent and other rounding boundaries against normal displayed answers; tiny aggregation noise can put an otherwise legitimate answer just outside an absolute tolerance.
Use a documented source scale and independent decimal computation, not a larger tolerance that conceals the discrepancy.
Do not add a hidden tiebreaker to force one gold answer.
Prefer natural inclusion of ties or a reviewed complete-pool policy when several correct top-N answers exist.
Do not combine `topK` with `sortOrder`, or explicit sorting with an unordered table policy.
The built-in `topK` comparator requires rank-sorted submitted rows even if `tableOrder` is set to `unordered`.
Generated guidance describes the sort order when the ranking keys are public columns.
Make the required ranked output order explicit in public wording or guidance and test it.
An unordered top-N selection requires another appropriate policy or a reviewed custom evaluator; do not impose hidden order on it.
If the current grader cannot express the legitimate answer set, hold the candidate or use an explicitly reviewed custom evaluator; do not redefine the business request to suit the comparator.
Legacy reference fields such as `tolerance` or `allow_column_permutation` are not substitutes for active evaluator settings.
For ordered list answers, keep `arrayOrderMatters: true` and state the ordering publicly.
List guidance follows `arrayOrderMatters` independently of `tableOrder` in Auto and JSON modes.
Exact comparison always preserves array order.
Use `tableOrder: "expected"` for non-table answers unless a verified reason requires another policy, and inspect the actual resulting public guidance.

## Required controls

Keep both positive and negative controls for this question, choosing cases relevant to its semantics:

- The canonical reference in the actual submission shape must pass.
- Legitimate numeric representations, precision, row arrangements, and tied alternatives must pass where permitted.
- A nearby wrong value, wrong sign/scale, wrong period, wrong denominator or population, and plausible wrong computation must fail when they produce different results.
- Missing/extra rows or fields, one corrupted entity/value pairing, and missing duplicate multiplicity must fail where applicable.
- Null, zero, empty result, and zero-denominator behavior must match public business meaning where encountered.
- Real submitted answers from the independent trials must receive the independently established verdict.

For a ranking, include the plausible incorrect selection obtained by ranking outside the requested category or before applying the intended eligibility.
For a time comparison, include a plausible full-year versus partial-year or unmatched-period answer.
Keep such counterexamples private.
Inspect whether the fixture actually distinguishes the intended logic from those shortcuts; coincidental equality does not demonstrate reasoning difficulty.

## Validate through both boundaries

Use an isolated temporary workspace for private controls; never place gold-bearing files where answering agents can read them.
From a local TypeScript validation script, import the current repository functions through absolute paths and run this sequence:

1. Parse the candidate with `questionSchema` and the evaluator with `evaluatorSettingsSchema`.
   Merge bank settings with `settings.questionOverrides[question.id]` exactly as the application does.
2. Run `validateReference(question.expected, effectiveSettings)`.
3. Check `validateSubmittedAnswer(question.answerFormat, referenceAnswerValue(question.expected))` for an ordinary canonical reference.
   With a complete top-K candidate pool, validate the full pool's structure and separately validate a legitimate K-row submitted answer; the full pool is not itself the target answer.
4. Run every control through `validateSubmittedAnswer()` and then `grade(expected, answer, effectiveSettings, answerFormat)`.
   An accepted live control must satisfy both boundaries.
   A structural rejection is not an incorrect analytical value; record which boundary rejects each negative control.
5. Exercise the ordinary answer-submission tool in live trials and retain its receipts, not just the final prose.

These checks verify syntax and scoring behavior, not source truth.
The independent source calculation and review are still required.

For a candidate already in an authorized staging bank, supported CLI operations are:

```sh
node dist/cli.js discover
node dist/cli.js evaluators.draft --file evaluator-draft.json
node dist/cli.js evaluators.calibrate --file calibration-request.json
```

The draft payload is `{ "bankId": "bank_REPLACE", "name": "Candidate grading checks", "settings": { ... } }`.
Put `calibrationExamples` in settings, each with `id`, `questionId`, `answer`, and `expectedStatus` (`correct`, `incorrect`, or `unscorable`).
The calibration request is `{ "draftId": "evaluatordraft_REPLACE", "bankRevisionId": "bankrev_REPLACE" }`.
Use current discovery for complete schemas.
Do not invoke the historical Windows `banks.check-answer` operation; it does not exist in this checkout.

Calibration grades with the question's public `answerFormat`.
Check live submission separately because grading can accept alternative representations that the submission tool rejects.
An empty calibration collection provides no validation evidence.
The current cap is 200 calibration examples per evaluator; keep every question's complete controls privately and validate per question rather than silently dropping tests to fit a bank-wide cap.
`banks.create` publishes a revision, not a transient draft; do not create production banks just to test an unpublished question.
Publishing an evaluator recalibrates it, but publication is a separate authorized step.

## Final evidence

Save the exact settings and public payload, production validation output, control inputs/expected verdicts, actual verdicts, and independently reviewed trial dispositions.
When changing only grading/reference data, rescore the original sealed answers and preserve the original assessment alongside the new one.
Do not claim that a deterministic pass, LLM judge agreement, or three matching model answers proves the gold correct.
