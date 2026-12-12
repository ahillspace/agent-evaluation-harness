# Benchmark question study

Reviewed on December 9, 2026.
These are sources for language and validation practices, not certifications that their questions or gold answers are error-free.
Study the request separately from private SQL, annotations, schema mappings, and answers.
Our target returns analytical answers through Tableau MCP; it is not being tested on writing SQL or reconstructing joins already owned by Tableau's semantic model.

## Sources and inspected examples

| Benchmark                                                                                                                                                                                                                                                  | Inspected material                                                                                           | Useful lesson                                                                                                                                   |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| [Spider](https://yale-lily.github.io/spider), [pinned question records](https://github.com/taoyds/spider/blob/b7b5b8c890cd30e35427348bb9eb8c6d1350ca7c/evaluation_examples/examples/dev.json)                                                              | Dev records 0-11 and 101, 203, 305, 407, 509, 611, 713, 815, 917, 999, 1021, 1033; wording compared with SQL | Questions can identify a population and measure directly without describing a join or execution plan.                                           |
| [BIRD Mini-Dev](https://huggingface.co/datasets/birdsql/bird_mini_dev/tree/5b256b5a9c17478f06ed6912612e9a14d17065c8), [release explanation](https://huggingface.co/datasets/birdsql/bird_mini_dev/blob/5b256b5a9c17478f06ed6912612e9a14d17065c8/README.md) | SQLite question IDs 0-9, with evidence and SQL examined where relevant                                       | Legitimate evidence defines unfamiliar business measures; it need not disclose query plans or schema-linking shortcuts.                         |
| [DataBench](https://huggingface.co/datasets/cardiffnlp/databench/tree/e75d53add267d2f9cfa32efd65ad77f0807adfad)                                                                                                                                            | First 20 QA records for 001_Forbes, including boolean, number, category, and list answers                    | Natural requests can be short and compositional; answer type and real tie rules must still be unambiguous.                                      |
| [BEAVER](https://github.com/peterbaile/beaver-may-2025/tree/bccdeb664d27b89ac296133b46553b8113912454), [warehouse questions](https://github.com/peterbaile/beaver-may-2025/blob/bccdeb664d27b89ac296133b46553b8113912454/dev_dw.json)                      | Warehouse records 0-11 and 20, 30, 40, 50, 60, 70, 80, 90, 100, 110, 119, 120; checked against reference SQL | Enterprise requests can name several required outputs and exact business constraints without narrating the relationships used to retrieve them. |

The downloaded Spider dev file contained 1,034 records, BEAVER warehouse file 121, and BIRD SQLite file 500; the review sampled the records listed above rather than auditing those entire benchmarks.
DataBench sample questions were read from its dataset viewer/API and checked against the displayed Forbes records; the linked revision identifies the source dataset.

## Short examples and interpretation

Spider dev record 4 asks:

> What is the average, minimum, and maximum age of all singers from France?

It names the measures and population, leaving execution to the solver.
Other sampled records show why language still needs scrutiny: singular winners, poorly scoped conjunctions, and implicit entity grain can leave room for unintended readings.

BIRD Mini-Dev question 0 asks:

> Among schools with a school-level SAT excellence rate above 0.3, what is the highest ages-5-17 free-meal eligibility rate?

Its separate evidence defines the SAT excellence measure.
This is an example of necessary domain context rather than a multi-step query recipe.
The pinned release describes removing unnecessary solution hints while correcting ambiguity and gold SQL.
Do not assume all earlier BIRD evidence follows that practice, or copy its definitions into unrelated datasets.

DataBench Forbes record 15 asks:

> List the top 3 countries with the most billionaires.

The request is compact and its criterion is clear.
Before using this style, inspect whether the real cutoff is tied and whether the question requires just identities or accompanying counts.
Its later sample includes an explicit alphabetical cutoff rule, illustrating that a tie convention can be a legitimate output constraint.

BEAVER warehouse record 10 asks:

> List the name and floor of the building with the largest floor number.

It expresses an analytical selection without reproducing its query.
Still verify what floor means in the underlying fixture; a concise benchmark question is not automatically a sufficient business definition.
Some other sampled BEAVER tasks prescribe detailed report layouts; those are useful only when that layout is part of the task being evaluated.

## Decisions for this skill

- Borrow natural business phrasing and sufficient scope, not a benchmark's hidden assumptions or incidental SQL order.
- Make output requirements public while keeping reference values and procedures private.
- Give access to business definitions needed for a fair answer; do not require guesswork to manufacture difficulty.
- Preserve difficulty from population reasoning, time comparisons, aggregation, composition, and ranking semantics supported by Tableau.
- Verify references and acceptance rules independently; popularity and model consensus cannot establish correctness.
- Author new questions for the modified fixture rather than copying these benchmark items and assuming their golds transfer.
