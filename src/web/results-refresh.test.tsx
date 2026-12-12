import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import type { RunComparison, RunSummary, WorkspaceView } from "../contracts.js";
import { Results, Comparison, ComparisonCheckbox } from "./results.js";

const { resource } = vi.hoisted(() => ({ resource: vi.fn() }));
vi.mock("./api.js", () => ({ command: vi.fn(), useResource: resource }));

it("offers a retry instead of presenting stale scores after a failed list refresh", () => {
  const workspace = {
    runs: [
      {
        id: "run",
        name: "Baseline",
        bankName: "Sales",
        createdAt: "2026-10-04T00:00:00Z",
        status: "completed",
        completed: 1,
        total: 1,
        failed: 0,
        selectedAssessmentPassId: "a",
        assessmentPasses: [
          {
            id: "a",
            name: "Previous score",
            status: "completed",
            coverage: { correct: 1, judged: 1, eligible: 1 },
            judgedAccuracy: 1,
          },
        ],
      },
    ],
    totalRuns: 1,
    blueprints: [],
  } as unknown as WorkspaceView;
  resource.mockReturnValue({
    data: { runs: workspace.runs, total: 1, nextOffset: null },
    error: new Error("Scores unavailable"),
    refresh: vi.fn(),
  });
  const html = renderToStaticMarkup(
    <Results workspace={workspace} refresh={() => {}} />,
  );
  expect(html).toContain("Scores unavailable");
  expect(html).toContain("Retry");
  expect(html).not.toContain("Previous score");
});

const comparison = {
  comparable: true,
  warnings: [],
  rows: [
    {
      runId: "first",
      name: "Baseline",
      status: "completed",
      completed: 1,
      failed: 0,
      total: 1,
      repetitions: 1,
      assessmentPass: {
        id: "rules+1",
        status: "completed",
        name: "Rules",
        coverage: { correct: 1, judged: 1, eligible: 1 },
        judgedAccuracy: 1,
      },
    },
  ],
} as unknown as RunComparison;
it("opens the exact assessment displayed in comparison even after a preference change", () => {
  const html = renderToStaticMarkup(
    <Comparison value={comparison} runs={[]} />,
  );
  expect(html).toContain('href="#/observe/first?score=rules%2B1"');
});

it.each([
  "Some selected runs or assessments are incomplete.",
  "Some runs have missing answers or unavailable deterministic assessments.",
  "Selected assessment sources, settings, judge policies, reference answers, or eligible question slots differ.",
])("explains a blocked comparison using the actual warning: %s", (warning) => {
  const html = renderToStaticMarkup(
    <Comparison
      runs={[]}
      value={{ ...comparison, comparable: false, warnings: [warning] }}
    />,
  );
  expect(html).toContain(warning);
  expect(html).not.toContain("different evaluation bases");
  expect(html).not.toContain("share a compatible comparison basis");
});

it("withdraws stale comparison results after a list refresh even with the same pass ID", () => {
  const row = comparison.rows[0]!;
  const pass = row.assessmentPass!;
  const run = {
    id: row.runId,
    status: row.status,
    completed: row.completed,
    total: row.total,
    failed: row.failed,
    assessmentPasses: [pass],
  } as RunSummary;
  const render = (runs: RunSummary[]) =>
    renderToStaticMarkup(<Comparison value={comparison} runs={runs} />);
  expect(render([run])).toContain("100.0%");
  expect(render([])).toContain("100.0%");
  for (const changed of [
    { ...run, status: "running" as const },
    { ...run, failed: 1, completed: 0 },
    { ...run, assessmentPasses: [{ ...pass, status: "running" as const }] },
    {
      ...run,
      assessmentPasses: [
        { ...pass, coverage: { ...pass.coverage, judged: 0, correct: 0 } },
      ],
    },
  ]) {
    const html = render([changed]);
    expect(html).toContain("compare again");
    expect(html).not.toContain("100.0%");
  }
});
it("allows removal at the comparison limit but blocks adding another run across pages", () => {
  const render = (count: number, id: string) =>
    renderToStaticMarkup(
      <ComparisonCheckbox
        run={{ id, name: "Run" } as RunSummary}
        count={count}
        pending={false}
        expectedPassIds={Object.fromEntries(
          Array.from({ length: count }, (_, i) => ["r" + i, "score"]),
        )}
        setChecked={() => {}}
      />,
    );
  expect(render(99, "r100")).not.toContain("disabled");
  expect(render(100, "r100")).toContain("disabled");
  expect(render(100, "r0")).not.toContain("disabled");
});
it("labels off-page progress as a snapshot and explains how to get fresh scores", () => {
  const row = comparison.rows[0]!;
  const live = {
    ...row,
    status: "running" as const,
    total: 2,
    assessmentPass: {
      ...row.assessmentPass!,
      status: "running" as const,
      coverage: { ...row.assessmentPass!.coverage, eligible: 2 },
    },
  };
  const html = renderToStaticMarkup(
    <Comparison
      value={{
        ...comparison,
        comparable: false,
        rows: [live],
        warnings: ["Some selected runs or assessments are incomplete."],
      }}
      runs={[]}
    />,
  );
  expect(html).toContain("1 / 2 judged");
  expect(html).toContain("snapshot");
  expect(html).toContain("compare again");
});
