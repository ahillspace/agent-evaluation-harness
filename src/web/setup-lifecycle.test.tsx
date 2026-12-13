import { AgentSettings } from "./agent-settings.js";
import { renderToStaticMarkup } from "react-dom/server";
import { createHash } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { judgeSchema, type RunView, type WorkspaceView } from "../contracts.js";
import { createLaunch, createResearchLaunch, initialSetup } from "./drafts.js";
import { RunConfiguration } from "./run-configuration.js";
import { Setup } from "./setup.js";
import {
  decodeSetupDraft,
  encodeSetupDraft,
  clearSetupDraft,
  launchDigest,
  reserveLaunchKey,
  setupDraftKey,
} from "./setup-draft.js";

afterEach(() => vi.unstubAllGlobals());
const draft = { ...initialSetup(), model: "edited", bankRevisionId: "v1" };

function session() {
  const data = new Map<string, string>();
  vi.stubGlobal("sessionStorage", {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => data.set(key, value),
    removeItem: (key: string) => data.delete(key),
  });
  return data;
}

it.each(["run", "research"])(
  "keeps a pending %s retry when nested settings change order only",
  async (kind) => {
    session();
    const keyFor = async (settings: string, questionIds = ["q1", "q2"]) => {
      const target = createLaunch({ ...draft, settings, questionIds });
      const input =
        kind === "run"
          ? target
          : createResearchLaunch(
              { ...draft, researcherModel: "r", researcherSettings: settings },
              target,
            );
      return reserveLaunchKey("w", await launchDigest(input, "copy"));
    };
    const a = '{"maxTurns":12,"reasoningEffort":"high"}';
    const b = '{"reasoningEffort":"high","maxTurns":12}';
    const key = await keyFor(a);
    expect(await keyFor(b)).toBe(key);
    const reordered = await keyFor(b, ["q2", "q1"]);
    expect(reordered).not.toBe(key);
    expect(await keyFor(b.replace("12", "13"), ["q2", "q1"])).not.toBe(
      reordered,
    );
  },
);

it("upgrades a matching pending retry from insertion order to canonical order", async () => {
  const data = session();
  const source = "run:r:copy";
  const input = createLaunch({
    ...draft,
    settings: '{"maxTurns":12,"reasoningEffort":"high"}',
  });
  const key = crypto.randomUUID();
  const digest = createHash("sha256")
    .update(JSON.stringify([source, input]))
    .digest("hex");
  data.set("retry:w", JSON.stringify({ key, digest }));
  expect(reserveLaunchKey("w", await launchDigest(input, source))).toBe(key);
  const changedOrder = createLaunch({
    ...draft,
    settings: '{"reasoningEffort":"high","maxTurns":12}',
  });
  expect(reserveLaunchKey("w", await launchDigest(changedOrder, source))).toBe(
    key,
  );
});

it("preserves retry identity separately when hidden judge settings prevent draft storage", async () => {
  const data = session();
  const unsafe = { ...draft, judgeSettings: '{"apiKey":"private-marker"}' };
  expect(() => encodeSetupDraft(unsafe, "evaluation", "")).toThrow(
    /credentials/,
  );
  const digest = await launchDigest(createLaunch(unsafe), "");
  const key = reserveLaunchKey("workspace", digest);
  const [metadata] = [...data.values()];
  expect(JSON.parse(metadata!)).toEqual({ key, digest: digest.current });
  const restored = decodeSetupDraft(encodeSetupDraft(draft, "evaluation", ""))!;
  const retry = await launchDigest(
    createLaunch(restored.draft),
    restored.source,
  );
  expect(reserveLaunchKey("workspace", retry)).toBe(key);
  expect(reserveLaunchKey("other", retry)).not.toBe(key);
  clearSetupDraft("workspace");
  expect(reserveLaunchKey("workspace", retry)).not.toBe(key);
});

it("separates explicit copies and blocks dispatch if no key can be saved", async () => {
  session();
  const input = createLaunch(draft);
  const first = await launchDigest(input, "run:r:first");
  const next = await launchDigest(input, "run:r:next");
  expect(reserveLaunchKey("workspace", first)).not.toBe(
    reserveLaunchKey("workspace", next),
  );
  vi.stubGlobal("sessionStorage", {
    getItem: () => null,
    setItem: () => {
      throw new Error("Quota exceeded");
    },
  });
  expect(() => reserveLaunchKey("workspace", first)).toThrow(/retry key/);
});

it("opens a fresh copy from the saved Run configuration", () => {
  const view = {
    run: {
      id: "r",
      manifest: {
        ...createLaunch(draft),
        bank: { id: "b", name: "Sales", number: 1 },
      },
    },
  } as unknown as RunView;
  const render = () =>
    renderToStaticMarkup(<RunConfiguration view={view} />).match(
      /href="#\/run[?]source=r&amp;copy=([^"]+)"/,
    )?.[1];
  const first = render();
  expect(first).toBeTruthy();
  const next = render();
  expect(next).toBeTruthy();
  expect(next).not.toBe(first);
});

it("binds a research retry to the full configuration and baseline", async () => {
  const research = {
    ...draft,
    research: true,
    researcherModel: "researcher",
    originalJudge: judgeSchema.parse({}),
    judgeEvidenceRequirement: undefined,
  };
  const input = createResearchLaunch(research, createLaunch(research));
  const source = "blueprint:copy";
  const pending = await launchDigest(input, source);
  const saved = decodeSetupDraft(
    encodeSetupDraft(research, "research", source),
  )!;
  const restored = createResearchLaunch(saved.draft, createLaunch(saved.draft));
  expect(await launchDigest(restored, saved.source)).toEqual(pending);
  for (const changed of [
    { ...input, maxCandidates: 2 },
    { ...input, baseline: { ...input.baseline, repetitions: 2 } },
    input.baseline,
  ]) {
    expect(await launchDigest(changed, source)).not.toBe(pending);
  }
});

it.each([
  ["run", { sourceRunId: "r" }],
  ["blueprint", { blueprintId: "r" }],
] as const)(
  "restores edits on reload but reads the frozen %s on a fresh copy",
  (kind, props) => {
    const workspace = {
      workspaceId: "w",
      banks: [{ id: "b", latestRevisionId: "v1" }],
      connections: [],
      blueprints: [],
    } as unknown as WorkspaceView;
    vi.stubGlobal("sessionStorage", {
      getItem: () => encodeSetupDraft(draft, "agent", kind + ":r:first"),
    });
    const render = (copyId: string) =>
      renderToStaticMarkup(
        <Setup
          workspace={workspace}
          refresh={() => {}}
          {...props}
          copyId={copyId}
        />,
      );
    expect(render("first")).toContain('value="edited"');
    expect(render("next")).toContain("Loading frozen run configuration");
  },
);

it("requires a choice after an interrupted external save and preserves the previous Run retry", async () => {
  const data = session();
  const external = {
    ...draft,
    targetKind: "external" as const,
    externalTarget: {
      kind: "external" as const,
      adapterId: "http",
      adapterVersion: 1,
      name: "Alpha",
      configuration: { endpoint: "https://example.invalid/a" },
    },
  };
  const source = "run:r:first";
  const key = reserveLaunchKey(
    "w",
    await launchDigest(createLaunch(external), source),
  );
  const workspace = {
    workspaceId: "w",
    banks: [{ id: "b", latestRevisionId: "v1" }],
    connections: [],
    blueprints: [],
  } as unknown as WorkspaceView;
  const render = () =>
    renderToStaticMarkup(<Setup workspace={workspace} refresh={() => {}} />);
  const interrupted = {
    ...external,
    externalRecordId: "second",
    externalSavePending: true,
  };
  const snapshot = encodeSetupDraft(interrupted, "agent", source);
  data.set(setupDraftKey("w")!, snapshot);
  expect(render()).toContain("Keep previous configuration");
  const restored = decodeSetupDraft(snapshot)!;
  expect(restored.draft.externalRecordId).toBe("second");
  const previous = { ...restored.draft, externalSavePending: undefined };
  data.set(setupDraftKey("w")!, encodeSetupDraft(previous, "agent", source));
  expect(render()).not.toContain("Keep previous configuration");
  expect(
    reserveLaunchKey(
      "w",
      await launchDigest(createLaunch(previous), restored.source),
    ),
  ).toBe(key);
});

it("uses agent defaults only until a timeout is chosen and preserves a pending retry across switches", async () => {
  session();
  const external = {
    ...draft,
    targetKind: "external" as const,
    externalTarget: {
      kind: "external" as const,
      adapterId: "http",
      adapterVersion: 1,
      name: "Alpha",
      configuration: { endpoint: "https://example.invalid/a" },
    },
  };
  expect(createLaunch(draft).limits.timeoutMs).toBe(300000);
  expect(createLaunch(external).limits.timeoutMs).toBe(120000);
  const original = { ...draft, timeoutSeconds: 5 };
  const key = reserveLaunchKey(
    "w",
    await launchDigest(createLaunch(original), ""),
  );
  const switched = decodeSetupDraft(
    encodeSetupDraft(
      { ...external, timeoutSeconds: original.timeoutSeconds },
      "evaluation",
      "",
    ),
  )!.draft;
  expect(createLaunch(switched).limits.timeoutMs).toBe(5000);
  const restored = createLaunch({ ...switched, targetKind: "managed" });
  expect(reserveLaunchKey("w", await launchDigest(restored, ""))).toBe(key);
});

const duplicateTurns = '{"maxTurns":1,"max\\u0054urns":500}';
it("flags duplicate agent settings and disables Code Mode edits that would erase them", () => {
  const html = renderToStaticMarkup(
    <AgentSettings
      draft={{ ...draft, settings: duplicateTurns }}
      set={() => {}}
      connections={[]}
    />,
  );
  expect(html).toContain("Duplicate JSON");
  expect(html).toMatch(/aria-label="Use Code Mode"[^>]*disabled/);
});
it.each([
  { settings: duplicateTurns },
  { judge: true, judgeModel: "judge", judgeSettings: duplicateTurns },
  { researcherSettings: duplicateTurns },
  {
    researchSettings: '{"allowedChanges":["tools"],"allowedChanges":["model"]}',
  },
  { researchSettings: '{"searchSpace":{"tools":[]},"searchSpace":{}}' },
  {
    researchSettings:
      '{"searchSpace":{"settings":{"maxTurns":[1],"maxTurns":[500]}}}',
  },
])("rejects ambiguous active launch options %o", (options) => {
  const setup = { ...draft, researcherModel: "researcher", ...options };
  expect(() => createResearchLaunch(setup, createLaunch(setup))).toThrow(
    /Duplicate JSON/,
  );
});

it.each(["sales,west", "day\ntwo", " * ", " ", " listing"])(
  "requires one review for ambiguous tool text %j only in an older copy",
  async (tools) => {
    session();
    const source = "blueprint:b:first";
    const edited = { ...draft, name: "My edits", tools, connectionId: "site" };
    const snapshot = (source: string) =>
      JSON.stringify({
        version: 1,
        source,
        section: "tools",
        draft: { ...edited, toolsAsJson: undefined },
      });
    const manual = decodeSetupDraft(snapshot(""))!.draft;
    const previous = createLaunch(manual);
    const key = reserveLaunchKey("w", await launchDigest(previous, source));
    const copy = decodeSetupDraft(snapshot(source))!.draft;
    expect(copy).toMatchObject({ tools, name: "My edits" });
    const reload = (value: typeof copy) =>
      decodeSetupDraft(encodeSetupDraft(value, "tools", source))!.draft;
    expect(() => createLaunch(reload(copy))).toThrow(/review.*tools/i);
    const retry = createLaunch(reload({ ...copy, toolsAsJson: false }));
    expect(retry).toEqual(previous);
    expect(reserveLaunchKey("w", await launchDigest(retry, source))).toBe(key);
    const exact = createLaunch(
      reload({ ...copy, toolsAsJson: true, tools: JSON.stringify([tools]) }),
    );
    expect(exact.target).toMatchObject({ agent: { tools: [tools] } });
    expect(reserveLaunchKey("w", await launchDigest(exact, source))).not.toBe(
      key,
    );
  },
);
