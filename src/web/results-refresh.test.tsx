import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import type { WorkspaceView } from "../contracts.js";
import { Results } from "./results.js";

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
