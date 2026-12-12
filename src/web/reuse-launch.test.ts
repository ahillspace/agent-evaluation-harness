import { expect, it } from "vitest";
import { launchSchema, researchSchema, type Blueprint } from "../contracts.js";
import { changedSetupConnections } from "./setup-discovery.js";
import { managedAgent } from "../contracts/targets.js";
import {
  createLaunch,
  createResearchLaunch,
  restoreSetup,
  suggestedName,
} from "./drafts.js";
import {
  decodeSetupDraft,
  encodeSetupDraft,
  restoreResearchSetup,
} from "./setup-draft.js";

const agent = { harness: "codex", model: "model" };
const launch = launchSchema.parse({
  agent,
  bankRevisionId: "bankrev",
  judge: {
    enabled: true,
    instructions: "Old",
    agent: { ...agent, systemPrompt: "Old" },
  },
});
function copy(
  changes: Partial<
    Pick<Blueprint, "name" | "target" | "judge" | "limits">
  > = {},
) {
  const source = {
    id: "blueprint",
    name: "Source",
    createdAt: "2026-01-01",
    target: launch.target,
    judge: launch.judge,
    limits: launch.limits,
    repetitions: 1,
    ...changes,
  };
  return { ...restoreSetup(source), bankRevisionId: launch.bankRevisionId };
}
it("preserves all bridge positions, and removes Tableau access without clearing model authentication", () => {
  const target = launchSchema.parse({
    ...launch,
    target: {
      kind: "managed",
      agent: {
        ...agent,
        connections: [
          {
            connectionId: "provider",
            provider: "openai",
            settings: { region: "test" },
          },
          { connectionId: "west" },
          { connectionId: "east", resourceId: "second" },
        ],
      },
    },
  }).target;
  const draft = copy({ target });
  const expected = managedAgent(target).connections;
  const bindings = (edits: Partial<typeof draft>) =>
    managedAgent(createLaunch({ ...draft, ...edits }).target).connections;
  expect(bindings({})).toStrictEqual(expected);
  expect(bindings({ resourceId: "first" })[1]?.resourceId).toBe("first");
  expect(bindings({ connectionId: "" })).toEqual([expected[0]]);
  expect(bindings({ includeOtherTableau: false })).toEqual(
    expected.slice(0, 2),
  );
  expect(bindings({ providerConnectionId: "" })).toEqual(expected.slice(1));
  expect(() =>
    createLaunch({ ...draft, connectionId: "", tools: "lookup" }),
  ).toThrow(/clear the tool allowlist/);
  expect(bindings({ connectionId: "new" })).toMatchObject([
    expected[0],
    { connectionId: "new" },
  ]);
});
it("rejects unavailable Tableau and Jev references only when those dependencies are selected", () => {
  const draft = copy();
  expect(() => createLaunch({ ...draft, connectionId: "deleted" }, [])).toThrow(
    /Tableau/,
  );
  const selected = {
    ...draft,
    jevEnabled: true,
    jevSelection: { ...draft.jevSelection, connectionId: "deleted" },
  };
  expect(() => createLaunch(selected, [])).toThrow(/Jev/);
  expect(
    createLaunch({ ...selected, jevEnabled: false }, []).jevJudge,
  ).toBeUndefined();
});
it("ignores hidden invalid judge settings on the disabled form", () => {
  expect(
    createLaunch({
      ...copy(),
      judge: false,
      judgeModel: "",
      judgeSettings: "{",
    }).judge,
  ).not.toHaveProperty("agent");
});
it("updates mirrored judge instructions but retains an independent system prompt", () => {
  const edit = (systemPrompt: string) =>
    createLaunch({
      ...copy({
        judge: {
          ...launch.judge,
          agent: { ...launch.judge.agent!, systemPrompt },
        },
      }),
      judgeInstructions: "New",
    }).judge;
  expect(edit("Old")).toMatchObject({
    instructions: "New",
    agent: { systemPrompt: "New" },
  });
  expect(edit("Separate")).toMatchObject({
    instructions: "New",
    agent: { systemPrompt: "Separate" },
  });
});
it("preserves CLI instructions, agent settings and exact millisecond durations through reuse and reload", () => {
  const draft = copy({ limits: { ...launch.limits, timeoutMs: 1001 } });
  const original = researchSchema.parse({
    baseline: launch,
    objective: "Study",
    guidance: "a".repeat(50000),
    researcher: {
      ...agent,
      systemPrompt: "System",
      settings: { authSource: "connection" },
      connections: [
        {
          connectionId: "research",
          provider: "openai",
          settings: { region: "test" },
        },
      ],
    },
    maxDurationMs: 60001,
  });
  const restored = restoreResearchSetup(draft, original);
  const saved = decodeSetupDraft(
    encodeSetupDraft(restored, "research", "run:r"),
  )!.draft;
  expect(saved.researchInstructions).toBe(original.objective);
  const baseline = createLaunch(saved);
  const input = createResearchLaunch(saved, baseline);
  expect(input.baseline.limits.timeoutMs).toBe(1001);
  expect(input.researcher).toEqual(original.researcher);
  expect(input.maxDurationMs).toBe(60001);
  expect(input.guidance).toBe(original.guidance);
  expect(
    createResearchLaunch(
      { ...saved, researchInstructions: "Edited" },
      baseline,
    ),
  ).toMatchObject({
    objective: "Edited",
    researcher: original.researcher,
    guidance: original.guidance,
  });
});
it("bounds copy and configuration suggestions without shortening user input", () => {
  const full = "a".repeat(200);
  expect(copy({ name: full }).name).toBe("a".repeat(195) + " copy");
  expect(suggestedName(full, "configuration")).toBe(
    "a".repeat(186) + " configuration",
  );
  expect(suggestedName("Short", "configuration")).toBe("Short configuration");
  expect(suggestedName("a".repeat(194) + "😀", "copy")).toBe(
    "a".repeat(194) + " copy",
  );
  expect(() => createLaunch({ ...copy(), name: full + "x" })).toThrow();
});
it("separates unedited instructions in legacy research copies while preserving edits", () => {
  const guidance = "X".repeat(20000);
  const legacy = restoreResearchSetup(
    copy(),
    researchSchema.parse({
      baseline: launch,
      objective: "Study",
      guidance,
      researcher: { ...agent, systemPrompt: "Saved prompt" },
    }),
  );
  function resume(researchInstructions: string) {
    const saved = JSON.stringify({
      version: 1,
      section: "research",
      source: "run:r",
      draft: { ...legacy, objective: "Study", researchInstructions },
    });
    return decodeSetupDraft(saved)!.draft;
  }
  const draft = resume("Study\n\nSaved prompt\n\n" + guidance);
  expect(draft.researchInstructions).toBe("Study");
  expect(createResearchLaunch(draft, createLaunch(draft))).toMatchObject({
    objective: "Study",
    guidance,
    researcher: { systemPrompt: "Saved prompt" },
  });
  expect(resume("Edited").researchInstructions).toBe("Edited");
  expect(resume("").researchInstructions).toBe("");
});
it("retains only selected model authentication on the researcher, independently of target Tableau tools", () => {
  const config = researchSchema.parse({
    baseline: launch,
    objective: "Study",
    researcher: {
      ...agent,
      tools: ["lookup"],
      connections: [
        {
          connectionId: "removed-site",
          provider: "tableau",
          settings: { site: "A" },
        },
        {
          connectionId: "research",
          provider: "openai",
          settings: { region: "west" },
        },
      ],
    },
  });
  const draft = restoreResearchSetup(
    { ...copy(), connectionId: "target", tools: "lookup" },
    config,
  );
  const baseline = createLaunch(draft);
  expect(managedAgent(baseline.target)).toMatchObject({
    tools: ["lookup"],
    connections: [{ connectionId: "target" }],
  });
  expect(createResearchLaunch(draft, baseline).researcher).toMatchObject({
    tools: [],
    connections: [config.researcher.connections[1]],
  });
  const local = { ...draft, researcherProviderConnectionId: "" };
  expect(createResearchLaunch(local, baseline).researcher.connections).toEqual(
    [],
  );
  expect(
    changedSetupConnections(local, [
      {
        id: "removed-site",
        provider: "tableau",
        name: "Old site",
        settings: { site: "B" },
        credentialFields: [],
        hasCredentials: true,
      },
    ]),
  ).toEqual([]);
});

it.each(
  [
    [" * "],
    ["one,two", "line\nbreak", " ", "\r", "other", "other"],
    ["*"],
    ['["literal"]'],
  ].map((tools) => ({ tools })),
)("preserves exact tool names $tools through reuse and reload", ({ tools }) => {
  const target = launchSchema.parse({
    ...launch,
    target: {
      kind: "managed",
      agent: { ...agent, tools, connections: [{ connectionId: "west" }] },
    },
  }).target;
  const restored = decodeSetupDraft(
    encodeSetupDraft(copy({ target }), "tools", "blueprint:copy"),
  )!.draft;
  expect(managedAgent(createLaunch(restored).target).tools).toEqual(tools);
});
it("retains manual comma and line separators", () => {
  const input = createLaunch({
    ...copy(),
    connectionId: "west",
    tools: " a,b \nc ",
  });
  expect(managedAgent(input.target).tools).toEqual(["a", "b", "c"]);
});
it("never interprets an incomplete exact list as ordinary names", () => {
  expect(() =>
    createLaunch({
      ...copy(),
      connectionId: "west",
      toolsAsJson: true,
      tools: '[" * ", ',
    }),
  ).toThrow(/JSON array/);
});
