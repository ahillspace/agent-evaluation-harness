# Private per-question record

Copy this structure into an author/reviewer workspace inaccessible to answering agents.
It is an evidence template, not a target prompt or an extra field in the bank schema.
Record blocked or intentionally skipped gates explicitly rather than leaving their status implied.

## Identity and intent

- Question ID and candidate revision/hash:
- Analytical intent and source of difficulty:
- Original draft, current public wording, and substantive change reasons:
- Public context, tags, answer format, generated evaluation guidance, and shared glossary/setup identity:

## Fixture and runtime

- Source file hashes and transformation/version:
- Row grain, date coverage, relevant definitions, and local/published consistency checks:
- Tableau site, datasource LUIDs, schema snapshot/hash, and refresh/content identity:
- Stock MCP package version, launch command, selected tools, initialization/schema visibility evidence:
- System prompt, tool mode, model settings, limits, and configuration hash:
- Credential reference only, never PATs or other secret values:

## Private reference and review

- Executable source calculation and unrounded result artifact:
- Independent calculation/decomposition and stock MCP queries/results:
- Material edge cases, rejected interpretations, and evidence distinguishing plausible shortcuts:
- Independent reviewer session/model identity:
- Blind interpretation/answer recorded before seeing the proposed gold:
- Reconciled findings, fixes, unresolved issues, and final review disposition:

## Grading

- Expected answer artifact and evaluator settings/revision:
- Public submission-schema results:
- Positive/negative controls and expected versus actual verdicts:
- Tie pool completeness evidence, precision/units, ordering, nulls, and duplicates as applicable:
- Any unsupported acceptance requirement or calibration limitation:

## Trial outcomes

| Agent/session | Exact model and reasoning               | Question/setup revision | Run/attempt ID | Submitted answer artifact | Deterministic result | Reviewed result and cause |
| ------------- | --------------------------------------- | ----------------------- | -------------- | ------------------------- | -------------------- | ------------------------- |
| Sol           | GPT-6.2 Sol, recorded reasoning setting |                         |                |                           |                      |                           |
| Luna 1        | Recorded Luna model, low                |                         |                |                           |                      |                           |
| Luna 2        | Same Luna model, low, fresh session     |                         |                |                           |                      |                           |
| Luna 3        | Same Luna model, low, fresh session     |                         |                |                           |                      |                           |

Distinguish correct, incorrect, unanswered, execution failure, and unavailable grading.
For each failure cite the relevant tool request/result and the specific source evidence supporting the diagnosis.
If answers converge, explain whether a common interpretation is reasonable or an identifiable shared model mistake.
Record any replacement attempt and why it was justified; retain the original.

## Decision

- Disposition: ready / verified hard / needs revision / blocked validation.
- Gate coverage, intentionally skipped stages, and remaining uncertainty:
- Accepted immutable revision IDs and preserved predecessor, if publication was authorized:
