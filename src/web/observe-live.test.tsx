import { expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { Observe, matchesQuestionFilter } from "./observe.js";
import { useResource } from "./api.js";
import { useObservation } from "./observation-stream.js";
import type { RunView } from "../contracts.js";

vi.mock("./api.js", () => ({
  useResource: vi.fn(() => ({ data: null, error: null, refresh: vi.fn() })),
}));
vi.mock("./observation-stream.js", () => ({
  mergeEvents: () => [],
  useObservation: vi.fn(),
}));
function render(
  status: RunView["run"]["status"],
  assessmentId?: string,
  cleanupPending?: true,
) {
  const view = {
    run: {
      id: "r",
      name: "Example",
      error: "Restart for cleanup.",
      status,
      cleanupPending,
      createdAt: "2026-10-04T12:00:00Z",
      manifest: {
        bank: { name: "B", id: "b" },
        questions: [{ id: "q", text: "Value?", expected: 42 }],
        target: { kind: "managed", agent: { harness: "codex" } },
        evaluator: { id: "e", settings: {} },
        repetitions: 1,
      },
    },
    progress: { total: 1, completed: 0, failed: 0 },
    results: [
      {
        id: "slot",
        questionId: "q",
        status: "running",
        repetition: 1,
        attemptIds: [],
      },
    ],
    attempts: [],
    allowedActions: ["halt"],
    selectedAssessmentPassId: "p",
    metrics: {
      outcome: {
        passId: "p",
        name: "Live",
        eligible: 1,
        judged: 0,
        correct: 0,
      },
      tokens: { input: { value: 123 } },
      time: { answerAfterStartupMs: { measured: 0 } },
      reliability: { answered: 0 },
    },
    assessmentPasses: [
      {
        id: "p",
        name: "Live",
        status: status === "completed" ? "completed" : "running",
        source: "deterministic",
        configuration: {},
        coverage: { judged: 0, eligible: 1, correct: 0 },
        judgedAccuracy: null,
        basis: {
          bankRevisionId: "b",
          evaluatorRevisionId: "e",
          excludedResultIds: [],
        },
        judgments: [
          { resultId: "slot", status: "unjudged", explanation: "Not graded." },
        ],
      },
    ],
  } as unknown as RunView;
  vi.mocked(useObservation).mockReturnValue({
    data: view,
    error: null,
    refresh: vi.fn(),
  });
  return renderToStaticMarkup(
    <Observe
      runId="r"
      initialAssessmentId={assessmentId}
      refreshWorkspace={() => {}}
    />,
  );
}
it("distinguishes a running question from an unjudged answer and blocks premature reviews", () => {
  const html = render("running");
  expect.soft(html).toContain("queue-dot running");
  expect(html).toMatch(
    /<button[^>]*disabled=""[^>]*>Review this question<\/button>/,
  );
});
it("surfaces the current halt reason and suppresses obsolete errors after completion", () => {
  expect(render("halted")).toContain("Restart for cleanup.");
  expect(render("completed")).not.toContain("Restart for cleanup.");
});

it("shows the recovery instruction while cancellation is blocked on cleanup", () => {
  expect(render("cancelling", undefined, true)).toContain(
    "Restart for cleanup.",
  );
  expect(render("cancelled")).not.toContain("Restart for cleanup.");
});

it("includes policy exclusions but distinguishes a reviewer's explicit exclusions", () => {
  expect(matchesQuestionFilter("Total", "q", "excluded", "", true)).toBe(true);
  expect(
    matchesQuestionFilter("Total", "q", "excluded", "", true, false, true),
  ).toBe(false);
});

it("withholds the saved count while a linked score loads and keeps run metrics visible", () => {
  const html = render("completed", "snapshot");
  expect(html).toContain("Opening linked score...");
  expect(html).not.toContain("0 judged · Live");
  expect(html).toContain(">Loading<");
  expect(html).toContain('title="123"');
});

it("offers explicit recovery from a rejected score link without showing the sole valid score as selected", async () => {
  const { command } =
    await vi.importActual<typeof import("./api.js")>("./api.js");
  const fetch = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValue(
      Response.json(
        { error: { code: "not_found", message: "Unknown score." } },
        { status: 404 },
      ),
    );
  try {
    const failure = await command("runs.assessment", {
      runId: "r",
      passId: "foreign",
    }).catch((cause: Error) => cause);
    expect(failure).toMatchObject({
      code: "not_found",
      message: "Unknown score.",
    });
    if (!(failure instanceof Error))
      throw new Error("Expected a rejected score link.");
    vi.mocked(useResource).mockReturnValueOnce({
      data: null,
      stale: false,
      error: failure,
      refresh: vi.fn(),
    });
    const html = render("completed", "foreign");
    expect(html).toContain("Unknown score.");
    expect(html).not.toContain("0 judged · Live");
    expect(html).toContain(">Unavailable<");
    expect(html).toContain("Open saved score");
    expect(html).not.toContain('aria-label="Saved score"');
    expect(html).not.toContain("Retry score details");
  } finally {
    fetch.mockRestore();
  }
});

it("allows a transient failure to retry the linked score", () => {
  vi.mocked(useResource).mockReturnValueOnce({
    data: null,
    stale: false,
    error: new Error("Offline"),
    refresh: vi.fn(),
  });
  const html = render("completed", "snapshot");
  expect(html).toContain("Retry score details");
  expect(html).not.toContain("Open saved score");
});
