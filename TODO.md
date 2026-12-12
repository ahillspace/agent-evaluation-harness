# TODO

- [x] Audit and clean the Spider question bank after the Tableau MCP variant runs finish.
      Published bank revision 2 and evaluator revision 3 on December 1, 2026, with 54 question corrections and all 112 reference answers checked against complete live source-table extracts.
      Preserved revision 1, historical run evidence, and a local backup under `.aeh/audits/spider-2026-12-01/`.

- [ ] Correct the published Spider datasource relationship from invoice lines to invoices.
      It currently joins invoice-line ID to invoice ID; the correct foreign key is `invoice_lines.invoice_id = invoices.id`.
      Questions q103/q104 include a verified multi-query workaround until the datasource relationship is corrected.

- [ ] Stop question findings from creating duplicate deterministic snapshots and cluttering the score cards.
      Reuse unchanged grading snapshots and keep snapshots saved only for findings out of the main score-card list.
      Preserve the exact grading evidence for each finding and keep existing finding links valid.

- [ ] Remove the double scrollbar in the run observer's Questions pane.
      On a long run, both the pane and the question list scroll vertically.
      Use one vertical scrollbar and keep the question filter accessible while scrolling.
