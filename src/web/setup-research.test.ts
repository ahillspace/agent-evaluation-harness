import { expect, it } from "vitest";
import { createLaunch, createResearchLaunch, initialSetup } from "./drafts.js";
import { decodeSetupDraft, encodeSetupDraft } from "./setup-draft.js";

const draft = {
  ...initialSetup(),
  bankRevisionId: "bank",
  model: "target",
  research: true,
  researcherModel: "researcher",
};
const baseline = createLaunch(draft);

it.each([
  ["maxCostUsd", "10e", /cost budget/i],
  ["maxCostUsd", "0x10", /cost budget/i],
  ["maxCostUsd", "1e999", /cost budget/i],
  ["maxCostUsd", "0", /cost budget/i],
  ["maxTotalTokens", "1000e", /token budget/i],
  ["maxTotalTokens", "0.5", /token budget/i],
  ["maxTotalTokens", "9007199254740993", /token budget/i],
] as const)(
  "retains an invalid %s entry %s and explains how to fix it after reload",
  (field, text, error) => {
    const saved = encodeSetupDraft({ ...draft, [field]: text }, "research", "");
    const restored = decodeSetupDraft(saved)!.draft;
    expect(restored[field]).toBe(text);
    expect(() => createResearchLaunch(restored, baseline)).toThrow(error);
  },
);

it("omits only blank optional budgets and keeps valid small costs and whole token limits", () => {
  const empty = createResearchLaunch(draft, baseline);
  expect(empty.maxCostUsd).toBeUndefined();
  expect(empty.maxTotalTokens).toBeUndefined();
  expect(
    createResearchLaunch(
      { ...draft, maxCostUsd: ".005", maxTotalTokens: "1e3" },
      baseline,
    ),
  ).toMatchObject({ maxCostUsd: 0.005, maxTotalTokens: 1000 });
});

it("keeps disabled stop guidance in the draft only, even if over the launch limit", () => {
  const disabled = {
    ...draft,
    allowResearcherStop: false,
    stopGuidance: "a".repeat(20001),
  };
  const saved = encodeSetupDraft(disabled, "research", "");
  const restored = decodeSetupDraft(saved)!.draft;
  expect(restored.stopGuidance).toEqual(disabled.stopGuidance);
  expect(createResearchLaunch(restored, baseline).stopGuidance).toBeUndefined();
  expect(() =>
    createResearchLaunch({ ...restored, allowResearcherStop: true }, baseline),
  ).toThrow(/stopGuidance/);
});
