import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import type { BankFinding } from "../contracts.js";
import { BankFindings } from "./bank-findings.js";

vi.mock("./api.js", () => ({
  useResource: () => ({
    data: [
      {
        id: "issue",
        bankId: "bank",
        bankRevisionId: "revision",
        questionId: "q1",
        kind: "datasource",
        title: "Check failed request",
        note: "",
        status: "open",
        createdAt: "2026-10-04T12:00:00Z",
        runId: "run",
        resultId: "slot",
        attemptId: "failed",
        passId: "score-after-retry",
      } satisfies BankFinding,
      {
        id: "incomplete",
        bankId: "bank",
        bankRevisionId: "other",
        questionId: "q2",
        kind: "reference",
        title: "Check reference",
        note: "",
        status: "open",
        createdAt: "2026-10-04T12:00:00Z",
        runId: "uncertain",
      } satisfies BankFinding,
    ],
  }),
}));

it("links the reported attempt independently of the selected score", () => {
  const html = renderToStaticMarkup(
    <BankFindings bankId="bank" onSaved={() => {}} />,
  );
  const query = html.match(/href="#\/observe\/run\?([^"]+)"/)?.[1];
  const params = new URLSearchParams(query?.replaceAll("&amp;", "&"));
  expect(Object.fromEntries(params)).toEqual({
    result: "slot",
    attempt: "failed",
    score: "score-after-retry",
  });
});

it("explains an unavailable source", () => {
  const html = renderToStaticMarkup(
    <BankFindings bankId="bank" onSaved={() => {}} />,
  );
  expect(html).not.toContain("#/observe/uncertain");
  expect(html).toContain("Source evidence unavailable");
});
