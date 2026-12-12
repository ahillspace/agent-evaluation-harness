import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import type { WorkspaceView } from "../contracts.js";
import { Banks } from "./banks.js";
import { Settings } from "./settings.js";
import { ConnectionEditor } from "./connection-editor.js";

const workspace: WorkspaceView = {
  banks: ["Alpha", "Beta"].map((name) => ({
    id: name,
    name,
    latestRevisionId: name + "-1",
    activeEvaluatorRevisionId: "default",
    createdAt: "2026-01-01T00:00:00Z",
    latestRevisionNumber: 1,
    questionCount: 1,
  })),
  runs: [],
  totalRuns: 0,
  connections: [],
  blueprints: [],
  researchSessions: [],
};

it("opens the routed settings section and falls back to connections", () => {
  const render = (section: string) =>
    renderToStaticMarkup(
      <Settings workspace={workspace} section={section} refresh={() => {}} />,
    );
  expect(render("external")).toContain("Add external agent");
  expect(render("harnesses")).toContain("Refresh discovery");
  expect(render("unknown")).toContain("Add connection");
});

it("selects the bank in the URL when available", () => {
  const render = (selectedBankId: string) =>
    renderToStaticMarkup(
      <Banks
        workspace={workspace}
        selectedBankId={selectedBankId}
        refresh={() => {}}
      />,
    );
  expect(render("Beta")).toContain("<h2>Beta</h2>");
  expect(render("missing")).toContain("<h2>Alpha</h2>");
});

it("reports invalid advanced Tableau options in the editor", () => {
  const render = (mcpArgs: string[] | number) =>
    renderToStaticMarkup(
      <ConnectionEditor
        connection={{
          id: "example",
          provider: "tableau",
          name: "Example",
          settings: { mcpArgs },
          credentialFields: [],
          hasCredentials: false,
        }}
        onClose={() => {}}
        onSaved={() => {}}
      />,
    );
  expect(render(42)).toContain('aria-invalid="true"');
  expect(render(["--token=example"])).toContain('aria-invalid="true"');
  expect(render(["server.js"])).toContain('aria-invalid="false"');
});
