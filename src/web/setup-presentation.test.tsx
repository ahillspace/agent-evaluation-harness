import { fixtureRuntime } from "../../tests/fixtures/application.js";
import { resolveJudge } from "../application/llm-judge.js";
import { RunTools } from "./run-tools.js";
import { JevConfiguration } from "./jev-configuration.js";
import { expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { EvaluationSettings } from "./evaluation-settings.js";
import { AgentSettings } from "./agent-settings.js";
import {
  createLaunch,
  initialSetup,
  restoreSetup,
  type SetupDraft,
} from "./drafts.js";
import { judgeSchema, launchSchema } from "../contracts.js";

function renderEvaluation(draft: SetupDraft) {
  return renderToStaticMarkup(
    <EvaluationSettings
      draft={draft}
      set={() => {}}
      setDraft={() => {}}
      evaluatorRevisions={[]}
      connections={[]}
    />,
  );
}
it("keeps evidence requirements with the enabled judge and advanced limits collapsed", () => {
  const html = renderEvaluation({ ...initialSetup(), judge: true });
  expect(html.indexOf("Repetitions")).toBeLessThan(
    html.indexOf("Judge evidence requirements"),
  );
  expect(html.indexOf("Add an LLM judge")).toBeLessThan(
    html.indexOf("Judge evidence requirements"),
  );
  expect(html).toContain("Advanced execution limits</summary>");
  expect(html).not.toContain("<details open");
});
it.each([
  [undefined, undefined, "No declaration (answer only)", undefined],
  [
    undefined,
    undefined,
    "No declaration (answer only)",
    judgeSchema.parse({}).instructions,
  ],
  [
    undefined,
    undefined,
    "No declaration (unspecified)",
    "Check lookup activity.",
  ],
  ["Custom", undefined, "No declaration (unspecified)", undefined],
  ["Custom", "answer", "Answer evidence only", undefined],
  [undefined, "unspecified", "Unspecified", undefined],
] as const)(
  "shows the effective judge requirement after reusing judge configuration %#",
  (instructions, evidenceRequirement, label, systemPrompt) => {
    const agent = { harness: "codex", model: "fixture", systemPrompt };
    const launch = launchSchema.parse({
      bankRevisionId: "bank",
      agent,
      judge: { enabled: true, agent, instructions, evidenceRequirement },
    });
    const draft = restoreSetup({
      id: "b",
      name: "Saved",
      createdAt: "2026-01-01",
      target: launch.target,
      judge: launch.judge,
      limits: launch.limits,
      repetitions: launch.repetitions,
    });
    expect(renderEvaluation(draft)).toContain(
      `<option value="${evidenceRequirement ?? ""}" selected="">${label}</option>`,
    );
    expect(
      createLaunch({ ...draft, bankRevisionId: launch.bankRevisionId }).judge
        .evidenceRequirement,
    ).toBe(evidenceRequirement);
  },
);
it("explains each harness's turn limits beside advanced model settings", () => {
  const render = (harness: "codex" | "claude") =>
    renderToStaticMarkup(
      <AgentSettings
        draft={{ ...initialSetup(), harness }}
        set={() => {}}
        connections={[]}
      />,
    );
  const codex = render("codex");
  expect(codex).toContain(
    "Limits reported tool calls and MCP helper operations",
  );
  expect(codex).toContain(
    "Standalone JavaScript in Code Mode falls outside this limit",
  );
  const claude = render("claude");
  expect(claude).toContain("Maximum agent steps within one question");
  expect(claude).toContain("not the number of questions");
});

it("offers a Codex Code Mode control and leaves invalid advanced drafts intact", () => {
  const render = (settings: string, harness = "codex" as "codex" | "claude") =>
    renderToStaticMarkup(
      <AgentSettings
        draft={{ ...initialSetup(), harness, settings }}
        set={() => {}}
        connections={[]}
      />,
    );
  expect(render("{}")).toMatch(/aria-label="Use Code Mode"[^>]*checked/);
  expect(render('{"codeMode":false}')).not.toMatch(
    /aria-label="Use Code Mode"[^>]*checked/,
  );
  const invalid = render('{"codeMode":');
  expect(invalid).toMatch(/aria-label="Use Code Mode"[^>]*disabled/);
  expect(invalid).toContain("{&quot;codeMode&quot;:");
  expect(render("{}", "claude")).not.toContain('aria-label="Use Code Mode"');
});

it("links connection management to Settings while preserving setup drafts", () => {
  const tools = renderToStaticMarkup(
    <RunTools
      draft={initialSetup()}
      set={() => {}}
      workspace={{ connections: [] }}
      discoveredTools={[]}
      discoveringTools={false}
      discoverTools={async () => {}}
    />,
  );
  const jev = renderToStaticMarkup(
    <JevConfiguration
      value={initialSetup().jevSelection}
      onChange={() => {}}
      connections={[]}
    />,
  );
  expect(tools).toContain('href="#/settings/connections"');
  expect(jev).toContain('href="#/settings/connections"');
  expect(tools).not.toContain("Add Tableau connection</button>");
  expect(jev).not.toContain("Add Jev connection</button>");
});

it.each([undefined, "Original rubric", "Independent policy."])(
  "shows only independent judge prompts when editing a restored rubric (%s)",
  async (systemPrompt) => {
    const agent = { harness: "codex", model: "fixture" };
    const launch = launchSchema.parse({
      bankRevisionId: "bank",
      agent,
      judge: {
        enabled: true,
        instructions: "Original rubric",
        agent: { ...agent, systemPrompt },
      },
    });
    const original = structuredClone(launch.judge);
    const draft = {
      ...restoreSetup({
        id: "b",
        name: "Saved",
        createdAt: "2026-01-01",
        target: launch.target,
        judge: launch.judge,
        limits: launch.limits,
        repetitions: 1,
      }),
      bankRevisionId: "bank",
      judgeInstructions: "Edited rubric",
    };
    const html = renderEvaluation(draft);
    expect(html.includes('aria-label="Saved judge system prompt"')).toBe(
      systemPrompt === "Independent policy.",
    );
    if (systemPrompt === "Independent policy.")
      expect(html).toContain(systemPrompt);
    const { judge } = createLaunch(draft);
    expect(judge.agent?.systemPrompt).toBe(
      systemPrompt === "Original rubric"
        ? "Edited rubric"
        : original.agent!.systemPrompt,
    );
    const resolved = await resolveJudge(fixtureRuntime(), judge);
    expect(resolved.agent?.systemPrompt).toBe(
      systemPrompt === "Independent policy." ? systemPrompt : "Edited rubric",
    );
    expect(launch.judge).toEqual(original);
  },
);
