import { fixtureRuntime } from "../../tests/fixtures/application.js";
import { resolveJudge } from "../application/llm-judge.js";
import { managedAgent } from "../contracts/targets.js";
import {
  updateSetupConnection,
  changedSetupConnections,
} from "./setup-discovery.js";
import {
  type ConnectionRecord,
  judgeSchema,
  researchSchema,
} from "../contracts.js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createLaunch, createResearchLaunch, initialSetup } from "./drafts.js";
import {
  clearSetupDraft,
  decodeSetupDraft,
  encodeSetupDraft,
  launchDigest,
  prepareSetupLaunch,
  reserveLaunchKey,
} from "./setup-draft.js";

const storage = new Map<string, string>();
const source = "blueprint:b:copy";
const questions = [{ id: "a" }, { id: "b" }];
const draft = {
  ...initialSetup(),
  model: "target",
  researcherModel: "researcher",
  bankRevisionId: "bank",
  providerConnectionId: "gateway",
  providerConnectionProvider: "openai",
  reviewedSettings: { gateway: { authMode: "api-key" } },
};
beforeEach(() => {
  storage.clear();
  vi.stubGlobal("sessionStorage", {
    getItem: (name: string) => storage.get(name) ?? null,
    setItem: (name: string, value: string) => storage.set(name, value),
    removeItem: (name: string) => storage.delete(name),
  });
});
afterEach(() => vi.unstubAllGlobals());

it("keeps a reviewed Run retry through another launch, reload and separate acknowledgment", async () => {
  const original = await launchDigest(createLaunch(draft), source, draft);
  const key = reserveLaunchKey("w", original);
  const research = createResearchLaunch(
    { ...draft, maxTargetInvocations: 1 },
    createLaunch(draft),
  );
  const other = await launchDigest(research, source, draft);
  const second = reserveLaunchKey("w", other);
  const saved = decodeSetupDraft(encodeSetupDraft(draft, "research", source))!;
  const retry = await launchDigest(
    createLaunch(saved.draft),
    saved.source,
    saved.draft,
  );
  expect(reserveLaunchKey("w", retry)).toBe(key);
  clearSetupDraft("w", key);
  expect(reserveLaunchKey("w", other)).toBe(second);
  expect(reserveLaunchKey("w", retry)).not.toBe(key);
  clearSetupDraft("w");
  expect(reserveLaunchKey("w", other)).not.toBe(second);
});

it.each([false, true])(
  "uses one full bank selection and replays the old wire form (research %s)",
  async (research) => {
    const prepare = (ids: string[]) =>
      prepareSetupLaunch(
        {
          ...draft,
          research,
          questionSelection: ids.length ? "selected" : "all",
          questionIds: ids,
        },
        source,
        [],
        questions,
        "w",
      );
    const all = await prepare([]);
    const key = reserveLaunchKey("w", all.digest);
    const full = await prepare(["a", "b"]);
    expect(full.input).toEqual(all.input);
    expect(reserveLaunchKey("w", full.digest)).toBe(key);
    for (const ids of [["b"], ["b", "a"]]) {
      const other = await prepare(ids);
      expect(reserveLaunchKey("w", other.digest)).not.toBe(key);
    }
    const explicit = createLaunch({ ...draft, questionIds: ["a", "b"] });
    const old = research ? createResearchLaunch(draft, explicit) : explicit;
    const legacy = await launchDigest(old, source);
    const prior = crypto.randomUUID();
    storage.set(
      "retry:w",
      JSON.stringify({ key: prior, digest: legacy.legacy }),
    );
    for (const ids of [[], ["a", "b"]]) {
      const retry = await prepare(ids);
      expect(retry.input).toEqual(old);
      expect(reserveLaunchKey("w", retry.digest)).toBe(prior);
    }
  },
);

it("preserves a pre-upgrade key without dispatching disabled stop guidance", async () => {
  const research = {
    ...draft,
    research: true,
    allowResearcherStop: false,
    stopGuidance: "Earlier instructions",
  };
  const previous = {
    ...createResearchLaunch(research, createLaunch(research)),
    stopGuidance: research.stopGuidance,
  };
  const key = reserveLaunchKey("w", await launchDigest(previous, source));
  const { input, digest } = await prepareSetupLaunch(
    research,
    source,
    [],
    questions,
    "w",
  );
  expect(input).not.toHaveProperty("stopGuidance");
  expect(reserveLaunchKey("w", digest)).toBe(key);
});

it.each([false, true])(
  "replays a lost launch with the previous judge prompt after editing a restored rubric (research %s)",
  async (research) => {
    const originalJudge = judgeSchema.parse({
      enabled: true,
      instructions: "Earlier",
      agent: { harness: "codex", model: "judge" },
    });
    const edited = {
      ...draft,
      research,
      judge: true,
      judgeModel: "judge",
      judgeInstructions: "Reviewed",
      originalJudge,
    };
    const baseline = createLaunch(edited);
    const oldBaseline = {
      ...baseline,
      judge: {
        ...baseline.judge,
        agent: {
          ...baseline.judge.agent!,
          systemPrompt: originalJudge.agent!.systemPrompt,
        },
      },
    };
    const previous = research
      ? createResearchLaunch(edited, oldBaseline)
      : oldBaseline;
    const key = reserveLaunchKey("w", await launchDigest(previous, source));
    const reload = decodeSetupDraft(
      encodeSetupDraft(edited, "evaluation", source),
    )!;
    const prepare = (instructions: string) =>
      prepareSetupLaunch(
        { ...reload.draft, judgeInstructions: instructions },
        source,
        [],
        questions,
        "w",
      );
    const changed = await prepare("Changed again");
    expect(reserveLaunchKey("w", changed.digest)).not.toBe(key);
    const retry = await prepare("Reviewed");
    expect(reserveLaunchKey("w", retry.digest)).toBe(key);
    expect(retry.input).toEqual(previous);
    clearSetupDraft("w", key);
    const fresh = await prepare("Reviewed");
    const launch =
      "baseline" in fresh.input ? fresh.input.baseline : fresh.input;
    expect(fresh.input).toEqual(previous);
    const resolved = await resolveJudge(fixtureRuntime(), launch.judge);
    expect(resolved.agent?.systemPrompt).toBe("Reviewed");
    expect(reserveLaunchKey("w", fresh.digest)).not.toBe(key);
  },
);

it.each([
  [false, "legacy"],
  [false, "current"],
  [true, "legacy"],
  [true, "current"],
] as const)(
  "keeps the pending key after reviewing a gateway and upgrading an edited judge (research %s, %s digest)",
  async (research, format) => {
    const gateway: ConnectionRecord = {
      id: "gateway",
      name: "Gateway",
      provider: "openai",
      credentialFields: ["apiKey"],
      hasCredentials: true,
      settings: draft.reviewedSettings.gateway,
    };
    const originalJudge = judgeSchema.parse({
      enabled: true,
      instructions: "Earlier",
      agent: { harness: "codex", model: "judge" },
    });
    const edited = {
      ...draft,
      research,
      judge: true,
      judgeModel: "judge",
      judgeInstructions: "Edited",
      originalJudge,
      reviewedSettings: {},
      allowResearcherStop: false,
      stopGuidance: "Previously included",
      questionSelection: "selected" as const,
      questionIds: questions.map((q) => q.id),
    };
    const request = createLaunch(edited);
    request.judge.agent!.systemPrompt = originalJudge.agent!.systemPrompt;
    const previous = research
      ? researchSchema.parse({
          ...createResearchLaunch(edited, request),
          stopGuidance: edited.stopGuidance,
        })
      : request;
    const key = crypto.randomUUID();
    storage.set(
      "retry:w",
      JSON.stringify({
        key,
        digest: (await launchDigest(previous, source))[format],
      }),
    );
    const restored = decodeSetupDraft(
      encodeSetupDraft(edited, "evaluation", source),
    )!.draft;
    expect(changedSetupConnections(restored, [gateway])).toEqual([gateway]);
    const reviewed = updateSetupConnection(restored, gateway);
    const prepare = (judgeInstructions: string) =>
      prepareSetupLaunch(
        { ...reviewed, judgeInstructions },
        source,
        [gateway],
        questions,
        "w",
      );
    const retry = await prepare("Edited");
    expect(reserveLaunchKey("w", retry.digest)).toBe(key);
    const baseline =
      "baseline" in retry.input ? retry.input.baseline : retry.input;
    expect(baseline.questionIds).toEqual(["a", "b"]);
    expect(managedAgent(baseline.target).connections[0]?.settings).toEqual(
      gateway.settings,
    );
    expect(retry.input).not.toHaveProperty("stopGuidance");
    expect(reserveLaunchKey("w", (await prepare("Edited")).digest)).toBe(key);
    expect(reserveLaunchKey("w", (await prepare("Different")).digest)).not.toBe(
      key,
    );
  },
);
