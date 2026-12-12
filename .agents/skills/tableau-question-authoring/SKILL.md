---
name: tableau-question-authoring
description: "Author or audit one natural-language Tableau benchmark question, independently establish its answer, harden deterministic grading, and validate it with Sol and Luna trials. Repeat per question when building a bank."
---

# Tableau question authoring

Produce one fair, reproducible analytical question with a defensible answer and tested acceptance rules.
Difficulty must come from interpreting and analyzing the data, rather than guessing unstated requirements or following a supplied recipe.
Repeat this entire process for every question; bank-level sampling does not replace individual validation.
This skill does not change datasets, existing questions, system prompts, MCP implementations, or production bank revisions without authorization for that work.

## Apply the requested validation protocol

The sequence below is the default per-question protocol.
When the user supplies a different model, reasoning level, or run sequence, record that explicit protocol before starting and use it instead of the default trial sequence.
Keep independent source verification, question review, and grading controls for every question under either protocol.
For a requested whole-bank run followed by three retests of its incorrect answers, freeze that initial failure selection and run three fresh independent repetitions of exactly that selection.
Do not replace it with a progressively shrinking retry-until-pass loop.
Preserve unanswered and infrastructure failures separately and investigate them rather than silently omitting them from coverage.
Record which default gates were replaced and why; never describe substituted trials as the default Sol/Luna protocol.

Read [writing guidance](references/writing.md) before drafting and [grading validation](references/grading.md) before configuring an answer.
The [benchmark study](references/benchmark-study.md) explains the source examples and their limitations.
Keep a private [question record](references/question-record.md) for evidence and decisions.

## 1. Establish the fixture and public contract

Offline drafting and grading checks may proceed before live access is ready, but the candidate remains blocked validation until source reconciliation, MCP verification, and the required trials are complete.

- Identify the exact modified fixture, source file hashes, transformation version, Tableau site, datasource LUIDs, schema, row grain, date coverage, timezone, and applicable business glossary.
  Recompute answers against this fixture; old table names or similar schemas do not make old answers valid.
- Verify the published datasource agrees with the local fixture on relevant rows and totals, including relationship multiplicity, nulls, and calculations.
  Investigate discrepancies before authoring against it.
- For parallel Hyper analysis, give each worker a private extract copy with a matching source hash; Hyper can exclusively lock a file even during reads.
  Preserve written calendar-date semantics when importing timestamp-bearing source files into an analysis engine with a different local timezone.
- Use the stock Tableau MCP server with its full, unabridged input schemas and initialization instructions.
  Record the exact package version and launch command.
  Do not use instructions-action, full-reference, selective-reference, or other experimental forks for these trials.
  Check the answering harness actually receives usable nested field and filter definitions; a configured server alone is not proof.
- Freeze one neutral system prompt, public dataset mapping/glossary, tool selection, tool mode, and reasonable token/time/turn budgets for the question's trials.
  Datasource LUIDs and general metadata belong in this shared setup, not as repeated query directions in each question.
  Do not tune the prompt in response to failures.
- Check available model identifiers and reasoning settings through runtime discovery.
  The answering sequence is GPT-6.2 Sol, then three independent Luna agents at low reasoning if Sol answers correctly.
  Record exact resolved model IDs and settings; do not silently substitute another model or reasoning level.
  Missing access or credentials blocks that gate and must be reported.

## 2. Write one business request

Draft the question from an analytical intent before looking for wording that matches a query implementation.
Specify the requested outcome, relevant population, time frame, measure, and output fields wherever they affect correctness.
Do not mechanically append every possible policy to every question.

For every added phrase, decide whether it defines which answer is correct or tells the agent how to find it.
Remove solution directions from the question, context, tags, output field names, examples, and evaluation guidance.
Keep necessary definitions and output requirements public.
Store feature-coverage tags, anticipated traps, and schema-path attribution privately when those annotations would hint at the solution; this harness sends question tags to the target.
If two reasonable interpretations produce different answers, resolve that ambiguity in ordinary business language or an accessible general glossary.
Do not conceal the distinction in the answer key.

One question may combine eligibility, time comparison, and ranking when they serve one coherent request.
It must remain independently answerable without another question's results or conversation.
Keep the original draft and an explanation of each substantive revision.
For schema/feature comparisons, apply the working-set and shortcut checks in [writing guidance](references/writing.md).
Capability attribution is a private hypothesis until the actual trace demonstrates use.

## 3. Establish the reference independently

Compute the answer reproducibly from the exact fixture using an author-side calculation, SQL, or other appropriate source method.
Save the executable calculation, input identities, unrounded values, units, output rows, and edge-case evidence privately.
Check the same result through stock Tableau MCP against the published datasource.
Agreement between two executions of the same unexamined query is insufficient; inspect the semantics and use an independent calculation or decomposition for the material logic.

Explicitly investigate plausible wrong interpretations: date endpoints, cohort membership, aggregation grain, weighting, denominators, duplicate entities, ranking scope, and cutoff ties where relevant.
A reference query that runs successfully is not proof that it answers the question.
Keep all reference values, solution paths, and review findings outside target-visible inputs and accessible target files/tools.

## 4. Obtain independent review

Use a fresh capable reviewer who did not author the question or reference calculation.
First give it only the candidate's public payload, shared setup, and read-only access to the fixture and stock MCP.
Withhold private feature, trap, and schema-path annotations as well as the proposed answer, so the reviewer is not primed toward a preferred interpretation or implementation.
Ask it to state the request's meaning, identify ambiguity or hints, and solve it without seeing the proposed answer.
Save its answer and interpretation before revealing the author reference and calculation for reconciliation.

The reviewer must then verify question/reference agreement, source correctness, public output requirements, and positive/negative grading controls.
Require explicit findings and a disposition, not an unexplained approval.
Resolve material disagreement with data and semantics rather than voting or assuming the author is right.
If a business definition cannot be inferred or established, hold the question for clarification.

## 5. Harden submission and deterministic grading

Follow [grading validation](references/grading.md).
Test both the public submission schema and the production deterministic evaluator.
The canonical target answer derived from the reference must be structurally submittable and grade correct; legitimate equivalents must pass and plausible wrong answers must fail.
Declare precision, units, ordering, duplicate, date, and tie policies only as needed, with compatible public requirements.
Do not use loose tolerances, aliases, or judge overrides to conceal a wrong reference or ambiguous question.

Inspect the actual outgoing public payload after harness-derived formats and guidance are added.
Check that it contains neither gold values nor private procedures, and that every required answer component is discoverable publicly.
Freeze the reviewed question, answer, grader, fixture, and setup identities before trials.

## 6. Run the answering trials

Use the harness's ordinary target execution and answer-submission path with only this question selected.
Keep golds and review materials inaccessible to every answering agent.
Verify that boundary through the target harness's actual enabled tools and filesystem/process permissions; a separate temporary directory under the same user is not isolation by itself.
Use fresh sessions with no prior attempts, answers, hints, or reviewer messages.
Independent means separate histories and isolated writable state, not three turns in one conversation.
The same read-only data and identical public setup are intentional.

1. Run one GPT-6.2 Sol answer attempt.
   Grade its sealed answer and inspect the question, reference, and tool trace on any failure.
2. If Sol's answer is independently confirmed correct, run three fresh Luna low attempts on the identical frozen question and setup.
   Record all three outcomes, including failures and missing answers.
3. Review every wrong answer and any repeated interpretation across agents using the rules below.
   Inspect successful answers too for lucky agreement or an overbroad grader.

Prefer serial trials when credentials share a Tableau session.
Use the owning harness's credential admission controls; do not race independent clients on a shared PAT.
Do not silently truncate schemas or data to fit limits.
If an infrastructure-only retry is justified, preserve the original attempt, fix the identified cause, and allow at most one replacement before reporting the blocker.
Do not keep sampling until a model passes.

## 7. Diagnose failures and decide

| Finding                                                                                             | Treatment                                                                                                                                 |
| --------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Wrong source result or reference logic                                                              | Correct the private reference, repeat independent review and grading checks, and rescore saved answers when the public task is unchanged. |
| Correct answer rejected by representation/precision policy                                          | Correct the narrow grading or public format defect; rerun controls and rescore without another target call when possible.                 |
| Several reasonable readings, missing definition, or hidden output requirement                       | Make the smallest natural-language clarification; review again and repeat trials on the new public revision.                              |
| Genuine reasoning, tool-use, arithmetic, or final-answer mistake with sufficient public information | Keep the hard question and record the demonstrated error; do not add hints or lower the standard.                                         |
| Timeout, unavailable server, authentication, harness schema loss, or unanswered attempt             | Record execution outcome separately; investigate the trace before attributing difficulty or correctness.                                  |

When agents converge on the same wrong answer, treat that as a strong ambiguity/reference warning, not proof of either a bad question or a bad model.
Explain their shared interpretation and show why the public wording and source data do or do not support it.
Different answers are not automatic evidence that the question is good either.
Model agreement, including unanimous agreement with the key, never replaces source verification.
Distinguish server row limits, provider model-context limits, and clipping of saved tool events.
A clipped event is incomplete audit evidence; it does not establish the exact payload the model received.
Record the owning boundary and remaining uncertainty before attributing a failure to missing data.
After each whole-bank trial, independently adjudicate every incorrect and unanswered result against the exact frozen public task, source calculation, grading policy, and tool trace.
Do not report a requested difficulty threshold as achieved while any apparent miss may be a question, key, or grading defect.
Preserve all full-run outcomes, including runs used to select or revise questions, so the final score is not presented as an untouched holdout.

A genuine Sol failure does not disqualify a rigorously verified hard question.
Record it as verified hard with the three Luna trials not run under the Sol-success gate; do not invent Luna results or weaken the question to unlock them.
Any public wording, context, format, or setup change invalidates comparability with earlier trials and requires fresh trials of that revision.
A reference/grader-only correction can reuse sealed answers only when the actual derived target-visible payload remains identical; it must be clearly labeled as rescoring and independently reviewed.
Recheck generated evaluation guidance because even a precision-policy correction can change public instructions and require fresh trials.

## Completion record

Finish with the exact candidate revision, public payload, fixture/setup provenance, reproducible reference, independent review, grading controls, run/attempt IDs, and one outcome row per answering attempt.
Report correct/incorrect answers separately from unanswered, execution failures, and unavailable grading.
State which gate remains blocked or was intentionally not entered.
Use one disposition: ready, verified hard, needs revision, or blocked validation.
Do not publish unresolved questions as validated or mutate old banks/runs to make their history match a new key.
When authorized to add the accepted question, publish a new immutable bank/evaluator revision and preserve the prior revision and this private record.
