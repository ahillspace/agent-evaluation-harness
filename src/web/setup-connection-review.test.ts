import { fixtureRuntime } from "../../tests/fixtures/application.js";
import { resolveJudge } from "../application/llm-judge.js";
import { judgeSchema, type ConnectionRecord } from "../contracts.js";
import { afterEach, expect, it, vi } from "vitest";
import { managedAgent } from "../contracts/targets.js";
import { createLaunch, createResearchLaunch, initialSetup } from "./drafts.js";
import {
  captureSelectedConnections,
  changedSetupConnections,
  updateSetupConnection,
} from "./setup-discovery.js";
import {
  decodeSetupDraft,
  encodeSetupDraft,
  launchDigest,
  prepareSetupLaunch,
  reserveLaunchKey,
} from "./setup-draft.js";

const site: ConnectionRecord = {
  id: "tableau",
  provider: "tableau",
  name: "Test site",
  hasCredentials: true,
  credentialFields: ["patValue"],
  settings: {
    server: "https://fixture.invalid",
    site: "first",
    patName: "test",
  },
};
const gateway: ConnectionRecord = {
  id: "gateway",
  provider: "openai",
  name: "Office",
  hasCredentials: true,
  credentialFields: ["apiKey"],
  settings: { authMode: "api-key", baseUrl: "https://one.invalid/v1" },
};
const fresh = {
  ...initialSetup(),
  model: "manual",
  bankRevisionId: "bank",
  tools: "lookup",
};
it("pins the selected site across refresh, reload and retry until its changed settings are accepted", async () => {
  const selected = captureSelectedConnections(
    fresh,
    { ...fresh, connectionId: site.id },
    [site],
  );
  const launch = createLaunch(selected, [site]);
  expect(managedAgent(launch.target).connections[0]?.settings).toEqual(
    site.settings,
  );
  const restored = decodeSetupDraft(
    encodeSetupDraft(selected, "tools", ""),
  )!.draft;
  const rotated = {
    ...site,
    name: "Renamed",
    settings: {
      site: "first",
      patName: "test",
      server: "https://fixture.invalid",
    },
  };
  expect(changedSetupConnections(restored, [rotated])).toEqual([]);
  expect(await launchDigest(createLaunch(restored, [rotated]), "")).toEqual(
    await launchDigest(launch, ""),
  );
  const changed = { ...site, settings: { ...site.settings, site: "second" } };
  expect(changedSetupConnections(restored, [changed])).toEqual([changed]);
  const accepted = updateSetupConnection(restored, changed);
  expect(changedSetupConnections(accepted, [changed])).toEqual([]);
  const agent = managedAgent(createLaunch(accepted, [changed]).target);
  expect(agent.connections[0]?.settings).toEqual(changed.settings);
  expect(agent.tools).toEqual(["lookup"]);
  expect(managedAgent(launch.target).connections[0]?.settings).toEqual(
    site.settings,
  );
  const cleared = captureSelectedConnections(
    accepted,
    { ...accepted, connectionId: "" },
    [changed],
  );
  expect(encodeSetupDraft(cleared, "tools", "")).not.toContain(
    "fixture.invalid",
  );
});

it("keeps all three roles bound to the reviewed provider without storing credentials or unrelated connections", () => {
  const selected = captureSelectedConnections(
    fresh,
    {
      ...fresh,
      tools: "",
      providerConnectionId: gateway.id,
      providerConnectionProvider: "openai",
      judge: true,
      judgeModel: "judge",
      judgeProviderConnectionId: gateway.id,
      judgeProviderConnectionProvider: "openai",
      research: true,
      researcherModel: "research",
      researcherProviderConnectionId: gateway.id,
      researcherProviderConnectionProvider: "openai",
    },
    [site, gateway],
  );
  const stored = encodeSetupDraft(selected, "agent", "");
  expect(stored).not.toContain("fixture.invalid");
  const draft = decodeSetupDraft(stored)!.draft;
  const changed = {
    ...gateway,
    settings: { ...gateway.settings, baseUrl: "https://two.invalid/v1" },
  };
  expect(changedSetupConnections(draft, [changed])).toEqual([changed]);
  for (const [reviewed, expected] of [
    [draft, gateway],
    [updateSetupConnection(draft, changed), changed],
  ] as const) {
    const baseline = createLaunch(reviewed);
    const research = createResearchLaunch(reviewed, baseline);
    for (const agent of [
      managedAgent(baseline.target),
      baseline.judge.agent!,
      research.researcher,
    ])
      expect(agent.connections[0]?.settings).toEqual(expected.settings);
  }
  expect(() =>
    encodeSetupDraft(
      { ...selected, reviewedSettings: { gateway: { apiKey: "placeholder" } } },
      "agent",
      "",
    ),
  ).toThrow(/credentials/);
});

it("does not approve a restored agent by selecting its gateway for a new judge", () => {
  const legacy = {
    ...fresh,
    tools: "",
    providerConnectionId: gateway.id,
    providerConnectionProvider: "openai",
  };
  const selected = captureSelectedConnections(
    legacy,
    {
      ...legacy,
      judge: true,
      judgeProviderConnectionId: gateway.id,
      judgeProviderConnectionProvider: "openai",
    },
    [gateway],
  );
  expect(changedSetupConnections(selected, [gateway])).toEqual([gateway]);
});

afterEach(() => vi.unstubAllGlobals());
it.each([false, true])(
  "requires review on restoring an unbound draft and preserves the pending retry key (research %s)",
  async (research) => {
    const launch = (draft: ReturnType<typeof initialSetup>) =>
      research
        ? createResearchLaunch(draft, createLaunch(draft))
        : createLaunch(draft);
    const old = {
      ...fresh,
      connectionId: site.id,
      research,
      researcherModel: "manual",
    };
    const json = JSON.stringify(
      { version: 1, section: "tools", source: "", draft: old },
      (key, value) => (key === "reviewedSettings" ? undefined : value),
    );
    const restored = decodeSetupDraft(json)!.draft;
    expect(launch(restored)).toEqual(launch(old));
    expect(changedSetupConnections(restored, [site])).toEqual([site]);
    expect(
      managedAgent(createLaunch(restored).target).connections[0]?.settings,
    ).toEqual({});
    const accepted = updateSetupConnection(restored, site);
    expect(changedSetupConnections(accepted, [site])).toEqual([]);
    expect(
      managedAgent(createLaunch(accepted).target).connections[0]?.settings,
    ).toEqual(site.settings);
    const key = crypto.randomUUID();
    let retry = JSON.stringify({
      key,
      digest: (await launchDigest(launch(old), "")).legacy,
    });
    vi.stubGlobal("sessionStorage", {
      getItem: () => retry,
      setItem: (_: string, value: string) => (retry = value),
    });
    const retryKey = async (draft: ReturnType<typeof initialSetup>) =>
      reserveLaunchKey("demo", await launchDigest(launch(draft), "", draft));
    expect(await retryKey(accepted)).toBe(key);
    const reloaded = decodeSetupDraft(
      encodeSetupDraft(accepted, "tools", ""),
    )!.draft;
    expect(await retryKey(reloaded)).toBe(key);
    expect(await retryKey({ ...reloaded, tools: "changed" })).not.toBe(key);
  },
);

it("reviews the active judge gateway and target site without changing a historical judge site on replay", async () => {
  const historic = {
    connectionId: site.id,
    provider: site.provider,
    settings: { site: "old" },
    credentialFields: [],
  };
  const model = {
    connectionId: gateway.id,
    provider: gateway.provider,
    settings: gateway.settings,
    credentialFields: gateway.credentialFields,
  };
  const originalJudge = judgeSchema.parse({
    enabled: true,
    agent: { harness: "codex", model: "judge", connections: [historic, model] },
  });
  const saved = {
    ...fresh,
    tools: "",
    originalJudge,
    judge: true,
    judgeModel: "judge",
    judgeProviderConnectionId: gateway.id,
    judgeProviderConnectionProvider: gateway.provider,
  };
  const prior = createLaunch(saved);
  expect(prior.judge.agent?.connections).toEqual([historic, model]);
  const key = crypto.randomUUID();
  let retry = JSON.stringify({
    key,
    digest: (await launchDigest(prior, "")).legacy,
  });
  vi.stubGlobal("sessionStorage", {
    getItem: () => retry,
    setItem: (_: string, value: string) => (retry = value),
  });
  const restored = decodeSetupDraft(
    encodeSetupDraft(saved, "evaluation", ""),
  )!.draft;
  for (const available of [[site, gateway], [gateway]]) {
    expect(changedSetupConnections(restored, available)).toEqual([]);
    const { input, digest } = await prepareSetupLaunch(
      restored,
      "",
      available,
      [{ id: "q" }],
      "demo",
    );
    expect(JSON.stringify(input)).toBe(JSON.stringify(prior));
    expect(reserveLaunchKey("demo", digest)).toBe(key);
  }
  const resolved = await resolveJudge(fixtureRuntime(), prior.judge);
  expect(resolved.agent?.connections).toEqual([model]);

  const moved = {
    ...gateway,
    settings: { ...gateway.settings, baseUrl: "https://two.invalid/v1" },
  };
  const shared = {
    ...restored,
    connectionId: site.id,
    originalConnections: [historic],
  };
  expect(changedSetupConnections(shared, [site, moved])).toEqual([site, moved]);
  const accepted = updateSetupConnection(
    updateSetupConnection(shared, site),
    moved,
  );
  expect(changedSetupConnections(accepted, [site, moved])).toEqual([]);
  const updated = createLaunch(accepted);
  expect(managedAgent(updated.target).connections[0]?.settings).toEqual(
    site.settings,
  );
  expect(updated.judge.agent?.connections).toEqual([
    historic,
    { ...model, settings: moved.settings },
  ]);
});
