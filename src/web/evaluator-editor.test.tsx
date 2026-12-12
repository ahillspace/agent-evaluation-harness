import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import {
  evaluatorSettingsSchema,
  type EvaluatorRevision,
} from "../contracts.js";
import { BankEvaluator } from "./bank-evaluator.js";

function render(evaluatorRevisions: EvaluatorRevision[]) {
  const workspace = {
    bank: {
      id: "bank",
      name: "Sales",
      createdAt: "2026-01-01",
      latestRevisionId: "r1",
      activeEvaluatorRevisionId: "active",
    },
    revisions: [],
    runs: [],
    totalRuns: 0,
    evaluatorRevisions,
    evaluatorDrafts: [],
  };
  return renderToStaticMarkup(
    <BankEvaluator workspace={workspace} refresh={() => {}} />,
  );
}

it("does not initialize a replacement when the active evaluator is missing", () => {
  const html = render([]);
  expect(html).toContain("Retry");
  expect(html).not.toContain("Publish and activate");
});

it("shows bank-wide aliases separately from question overrides", () => {
  const settings = evaluatorSettingsSchema.parse({
    columnAliases: { sales: ["total"] },
    questionOverrides: { q: { columnAliases: { sales: ["local"] } } },
  });
  const html = render([
    {
      id: "active",
      name: "Sales",
      number: 1,
      bankId: "bank",
      settings,
      createdAt: "2026-01-01",
      digest: "digest",
    },
  ]);
  expect(html).toMatch(/aria-label="Column aliases"[^>]*>[^<]*total/);
  expect(html).toMatch(
    /aria-label="Question-specific evaluator overrides"[^>]*>[^<]*local/,
  );
});
