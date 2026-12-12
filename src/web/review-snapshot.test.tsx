import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import type { AssessmentPass, RunView } from "../contracts.js";
import { useResource } from "./api.js";
import { ReviewDialog } from "./human-review.js";

vi.mock("./api.js", () => ({
  command: vi.fn(),
  useResource: vi.fn(() => ({ data: null, error: null })),
}));

it("reviews only answers frozen in the selected pass after resume", () => {
  const question = { id: "q", text: "Count?", expected: 42 };
  const view = {
    run: {
      id: "run",
      manifest: { bank: { questions: [question] }, questions: [question] },
    },
    results: [
      {
        id: "slot",
        questionId: "q",
        status: "completed",
        completedAttemptId: "later",
        attemptIds: ["later"],
      },
    ],
    attempts: [{ id: "later", resultId: "slot", status: "completed" }],
  } as RunView;
  const pass = {
    id: "parent",
    name: "Reviewed while paused",
    configuration: {},
    judgments: [
      {
        resultId: "slot",
        status: "unjudged",
        explanation: "Execution pending.",
      },
    ],
    coverage: { eligible: 1, correct: 0, judged: 0 },
    judgedAccuracy: null,
  } as AssessmentPass;
  const html = renderToStaticMarkup(
    <ReviewDialog
      view={view}
      pass={pass}
      onClose={() => {}}
      onSaved={() => {}}
    />,
  );
  expect(html).toContain('<option value="correct" disabled="">Pass</option>');
  expect(html).toContain('<option value="incorrect" disabled="">Fail</option>');
  expect(html).toContain(
    '<option value="excluded">Exclude from this score</option>',
  );
  expect(html).toContain("another score");
  expect(useResource).toHaveBeenCalledWith(
    "runs.attempt",
    { runId: "run", attemptId: "" },
    undefined,
    false,
  );
});
