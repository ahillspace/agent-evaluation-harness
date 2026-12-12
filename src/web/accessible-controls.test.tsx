import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { ExternalAgentEditor } from "./external-agents.js";
import { AssessmentSelector } from "./assessment-controls.js";
import type { AssessmentPassSummary } from "../contracts/assessment-passes.js";

it("names the external agent deployment label input", () => {
  const html = renderToStaticMarkup(<ExternalAgentEditor />);
  expect(html).toMatch(/<input[^>]+aria-label="Deployment label"/);
});

it("keeps a saved score focusable but unavailable during refresh", () => {
  const html = renderToStaticMarkup(
    <AssessmentSelector
      runId="run"
      passes={[{ id: "pass", name: "Review" } as AssessmentPassSummary]}
      onSaved={() => {}}
      disabled
    />,
  );
  expect(html).toMatch(/<select[^>]+aria-disabled="true"/);
  expect(html).not.toMatch(/<select[^>]+ disabled=/);
  expect(html).toMatch(/<option[^>]+ disabled=/);
});
