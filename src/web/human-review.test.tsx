import { expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { AssessmentPass, RunView } from "../contracts.js";
import {
  ReviewDialog,
  unansweredReviewBatch,
  unansweredReviewResultIds,
} from "./human-review.js";
import { RunQuestions } from "./observation-questions.js";
import { JsonView } from "./ui.js";
import { useResource } from "./api.js";

vi.mock("./api.js", () => ({
  command: vi.fn(),
  useResource: vi.fn(() => ({ data: null, error: null, refresh: vi.fn() })),
}));
vi.mock("./observation-stream.js", () => ({
  useObservation: () => ({ data: null, error: null }),
  mergeEvents: (left: unknown[], right: unknown[]) => [...left, ...right],
}));

const view = {
  run: {
    id: "run",
    status: "completed",
    manifest: {
      bank: { id: "bank", questions: [{ id: "q", expected: 42 }] },
      questions: [{ id: "q", text: "Count the customers.", expected: 42 }],
      target: { kind: "managed", agent: { harness: "codex" } },
      evaluator: { id: "evaluator", settings: { questionOverrides: {} } },
    },
  },
  results: [
    {
      id: "failed",
      questionId: "q",
      status: "failed",
      repetition: 1,
      attemptIds: ["failed-attempt"],
    },
  ],
  attempts: [
    {
      id: "failed-attempt",
      resultId: "failed",
      status: "failed",
      error: "The attempt timed out before an answer was submitted.",
    },
  ],
  progress: { total: 1, completed: 0, failed: 1 },
} as RunView;
const pass = {
  id: "parent",
  name: "Original deterministic",
  source: "deterministic",
  status: "completed",
  basis: { bankRevisionId: "bank", evaluatorRevisionId: "evaluator" },
  configuration: {},
  judgments: [
    { resultId: "failed", status: "unjudged", explanation: "No answer." },
  ],
  coverage: { judged: 0, eligible: 1, correct: 0, unjudged: 1 },
  judgedAccuracy: null,
} as AssessmentPass;

it("permits an incorrect review of a failed execution while forbidding a correct verdict", () => {
  const html = renderToStaticMarkup(
    <ReviewDialog
      view={view}
      pass={pass}
      onClose={() => {}}
      onSaved={() => {}}
    />,
  );
  expect(html).toContain('<option value="correct" disabled="">Pass</option>');
  expect(html).toContain('<option value="incorrect">Fail</option>');
  expect(html).toContain(
    "The attempt timed out before an answer was submitted.",
  );
  expect(useResource).toHaveBeenCalledWith(
    "runs.attempt",
    { runId: "run", attemptId: "failed-attempt" },
    undefined,
    true,
  );
});

it("bulk review selects only failed questions that are neither excluded nor already incorrect", () => {
  const additional = {
    ...view,
    results: [
      ...view.results,
      { ...view.results[0]!, id: "pending", status: "pending" },
      { ...view.results[0]!, id: "excluded" },
      { ...view.results[0]!, id: "already-incorrect" },
      { ...view.results[0]!, id: "not-in-pass" },
    ],
  } as RunView;
  const selected = {
    ...pass,
    judgments: [
      ...pass.judgments,
      { resultId: "pending", status: "unjudged", explanation: "Pending." },
      { resultId: "excluded", status: "excluded", explanation: "Excluded." },
      {
        resultId: "already-incorrect",
        status: "incorrect",
        explanation: "Reviewed.",
      },
    ],
  } as AssessmentPass;
  expect(unansweredReviewResultIds(additional, selected)).toEqual(["failed"]);
  const html = renderToStaticMarkup(
    <ReviewDialog
      view={additional}
      pass={selected}
      unansweredOnly
      onClose={() => {}}
      onSaved={() => {}}
    />,
  );
  expect(html).toContain("Mark unanswered incorrect");
  expect(html).toContain("1 unanswered question");
  expect(html).toContain("Reason for marking unanswered questions incorrect");
  expect(html).not.toContain('value="pending"');
  expect(html).not.toContain('value="excluded"');
  expect(html).toContain('disabled=""');
});

it("shows a reviewed incorrect outcome without hiding its failed execution", () => {
  const reviewed = {
    ...pass,
    source: "human",
    judgments: [
      {
        resultId: "failed",
        status: "incorrect",
        explanation: "The agent did not answer.",
        review: {
          reviewer: "Reviewer",
          note: "The agent did not answer.",
          previousStatus: "unjudged",
          createdAt: "2026-12-08T12:00:00Z",
        },
      },
    ],
  } as AssessmentPass;
  const html = renderToStaticMarkup(
    <RunQuestions
      view={view}
      pass={reviewed}
      selectedResultId="failed"
      onSelectResult={() => {}}
      onReview={() => {}}
    />,
  );
  expect(html).toContain('class="queue-dot incorrect"');
  expect(html).toContain("Execution failed");
  expect(html).toContain("The agent did not answer.");
  expect(html).toContain(
    "The attempt timed out before an answer was submitted.",
  );
});

it("keeps failed execution status when review only adds a note", () => {
  const noted = {
    ...pass,
    source: "human",
    judgments: [
      {
        ...pass.judgments[0]!,
        review: {
          reviewer: "Reviewer",
          note: "Inspect this timeout before retrying.",
          previousStatus: "unjudged",
          createdAt: "2026-12-08T12:00:00Z",
        },
      },
    ],
  } as AssessmentPass;
  const html = renderToStaticMarkup(
    <RunQuestions
      view={view}
      pass={noted}
      selectedResultId="failed"
      onSelectResult={() => {}}
      onReview={() => {}}
    />,
  );
  expect(html).toContain('class="queue-dot failed"');
  expect(html).not.toContain('class="queue-dot unjudged"');
});

it.each([false, 0, null, "", undefined])(
  "discloses recorded comparison details for %j only when present",
  (details) => {
    const result = {
      ...view.results[0]!,
      id: "done",
      status: "completed" as const,
    };
    const judgment = {
      resultId: result.id,
      status: "correct" as const,
      explanation: "Custom evaluator verdict.",
      details,
    };
    const html = renderToStaticMarkup(
      <RunQuestions
        view={{ ...view, results: [result], attempts: [] }}
        pass={{ ...pass, judgments: [judgment] }}
        selectedResultId={result.id}
        onSelectResult={() => {}}
        onReview={() => {}}
      />,
    );
    if (details === undefined) expect(html).not.toContain("Comparison details");
    else {
      expect(html).toContain("Comparison details");
      expect(html).toContain(
        renderToStaticMarkup(<JsonView value={details} />),
      );
    }
  },
);

it("checks each failed judgment a bounded number of times and keeps result order", () => {
  const results = Array.from({ length: 400 }, (_, i) => ({
    ...view.results[0]!,
    id: "failure-" + i,
  }));
  let reads = 0;
  const judgments = results.toReversed().map((result) => ({
    ...pass.judgments[0]!,
    get resultId() {
      reads++;
      return result.id;
    },
  }));
  expect(
    unansweredReviewResultIds({ ...view, results }, { ...pass, judgments }),
  ).toEqual(results.map((r) => r.id));
  expect(reads).toBeLessThanOrEqual(results.length * 3);
});

it("discloses and limits the first review batch, leaving the rest available on the derived score", () => {
  const results = Array.from({ length: 10100 }, (_, i) => ({
    ...view.results[0]!,
    id: "result" + i,
    questionId: "q" + (i % 101),
    repetition: Math.floor(i / 101) + 1,
  }));
  const judgments = results.map((result) => ({
    ...pass.judgments[0]!,
    resultId: result.id,
  }));
  const render = () =>
    renderToStaticMarkup(
      <ReviewDialog
        view={{ ...view, results }}
        pass={{ ...pass, judgments }}
        unansweredOnly
        onClose={() => {}}
        onSaved={() => {}}
      />,
    );
  const first = render();
  expect(first).toContain("10000 unanswered questions");
  expect(first).toContain("100 more");
  expect(first).toContain('value="result9999"');
  expect(first).not.toContain('value="result10000"');
  for (const judgment of judgments.slice(0, 10000))
    judgment.status = "incorrect";
  const second = render();
  expect(second).toContain("100 unanswered questions");
  expect(second).toContain('value="result10000"');
  expect(second).not.toContain('value="result9999"');
});

it.each([true, false])(
  "shows launch context and guidance beside the selected reference (bulk %s)",
  (unansweredOnly) => {
    const question = {
      ...view.run.manifest.questions[0]!,
      context: "Exclude transfers.",
      evaluationGuidance: "Round to two decimals.",
    };
    const reviewed = {
      ...view,
      run: {
        ...view.run,
        manifest: { ...view.run.manifest, questions: [question] },
      },
    };
    const referenceBank = {
      ...view.run.manifest.bank,
      questions: [
        {
          ...question,
          context: "Other context",
          evaluationGuidance: "Other guidance",
          expected: 819,
        },
      ],
    };
    const html = renderToStaticMarkup(
      <ReviewDialog
        view={reviewed}
        pass={{ ...pass, configuration: { referenceBank } }}
        unansweredOnly={unansweredOnly}
        onClose={() => {}}
        onSaved={() => {}}
      />,
    );
    expect(html).toContain("Exclude transfers.");
    expect(html).toContain("Round to two decimals.");
    expect(html).not.toContain("Other context");
    expect(html).not.toContain("Other guidance");
    expect(html).toContain("819");
  },
);

it("sizes bulk overrides by escaped UTF-8 request bytes including identifiers and review metadata", () => {
  const header = {
    runId: "run",
    parentPassId: "parent",
    expectedParentVersion: "v",
    reviewer: "Léa",
    name: "Å".repeat(180),
  };
  const ids = Array.from({ length: 10100 }, (_, i) => 'task-"' + i);
  const note = '界"\n'.repeat(427) + "!";
  const overrides = unansweredReviewBatch(ids, header, note);
  expect(overrides.length).toBeGreaterThan(0);
  expect(overrides.length).toBeLessThan(10000);
  expect(overrides.map((o) => o.resultId)).toEqual(
    ids.slice(0, overrides.length),
  );
  expect(overrides.every((o) => o.note === note && o.verdict === false)).toBe(
    true,
  );
  expect(
    Buffer.byteLength(JSON.stringify({ ...header, overrides })),
  ).toBeLessThanOrEqual(8000000);
  const more = [
    ...overrides,
    { ...overrides[0]!, resultId: ids[overrides.length] },
  ];
  expect(
    Buffer.byteLength(JSON.stringify({ ...header, overrides: more })),
  ).toBeGreaterThan(8000000);
});

it("suggests a usable review name even when the parent name is near the limit", () => {
  const html = renderToStaticMarkup(
    <ReviewDialog
      view={view}
      pass={{ ...pass, name: "A".repeat(180) }}
      unansweredOnly
      onClose={() => {}}
      onSaved={() => {}}
    />,
  );
  const name = html.match(/aria-label="Review name"[^>]*value="([^"]+)"/u)?.[1];
  expect(name).toBeTruthy();
  expect(name!.length).toBeLessThanOrEqual(200);
});
