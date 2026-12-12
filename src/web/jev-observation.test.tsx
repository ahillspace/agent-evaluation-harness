import { expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { AssessmentPass, RunView } from "../contracts.js";
import {
  matchesQuestionFilter,
  RunQuestions,
} from "./observation-questions.js";

it("includes flagged correct judgments in Needs attention without overriding search", () => {
  expect(matchesQuestionFilter("Revenue", "q", "correct", "", true, true)).toBe(
    true,
  );
  expect(
    matchesQuestionFilter("Revenue", "q", "correct", "unrelated", true, true),
  ).toBe(false);
  expect(
    matchesQuestionFilter("Revenue", "q", "correct", "", true, false),
  ).toBe(false);
});

it("shows warnings for the selected score and history only for its attempt", () => {
  const view = {
    run: {
      id: "r",
      status: "completed",
      manifest: {
        bank: { id: "b" },
        target: { kind: "external" },
        questions: [{ id: "q", text: "Revenue?", expected: 42 }],
        evaluator: { id: "e", settings: {} },
      },
    },
    results: [
      {
        id: "s",
        questionId: "q",
        repetition: 1,
        status: "completed",
        completedAttemptId: "t",
      },
    ],
    attempts: [
      { id: "failed", resultId: "s", number: 1, status: "failed" },
      { id: "t", resultId: "s", number: 2, status: "completed" },
    ],
    progress: { completed: 1, total: 1 },
    jevAssessments: ["Selected", "Historical", "Draft", "Other attempt"].map(
      (name, i) => ({
        id: name,
        profileName: name,
        profileRevisionNumber: 1,
        createdAt: "2026-01-01",
        attemptId: i === 3 ? "another" : "t",
        resultId: "s",
        status: "completed",
        published: i !== 2,
        reviewRequired: i === 0,
      }),
    ),
  } as unknown as RunView;
  function render(jevAssessmentId: string, selectedAttemptId?: string) {
    const pass = {
      configuration: {},
      basis: { bankRevisionId: "b", evaluatorRevisionId: "e" },
      source: "jev",
      judgments: [
        { resultId: "s", attemptId: "t", status: "correct", jevAssessmentId },
      ],
    } as AssessmentPass;
    return renderToStaticMarkup(
      <RunQuestions
        view={view}
        pass={pass}
        onReview={() => {}}
        selectedResultId="s"
        selectedAttemptId={selectedAttemptId}
        onSelectResult={() => {}}
      />,
    );
  }
  const html = render("Selected");
  expect(html).not.toContain("View attempt 2");
  const failed = render("Selected", "failed");
  expect(failed).toContain("View attempt 2");
  expect(failed).toContain("Selected · revision 1");
  expect(failed).not.toContain("Historical · revision 1");
  expect(html.split('class="activity-panel"')[0]).toContain("Needs review");
  expect(render("Historical").split('class="activity-panel"')[0]).not.toContain(
    "Needs review",
  );
  expect(html).toContain("Historical · revision 1");
  expect(html).toContain("Preview");
  expect(html).not.toContain("Other attempt");
  expect(html.match(/Inspect recorded request and provenance/g)).toHaveLength(
    3,
  );
});
