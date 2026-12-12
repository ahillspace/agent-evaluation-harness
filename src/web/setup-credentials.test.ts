import { expect, it } from "vitest";
import { initialSetup, researchOptions, roleSettings } from "./drafts.js";
import { decodeSetupDraft, encodeSetupDraft } from "./setup-draft.js";

it("keeps inline environment credentials out of role launch payloads", () => {
  expect(() =>
    roleSettings('{"environment":{"ANTHROPIC_API_KEY":"example"}}', ""),
  ).toThrow(/credentials/);
});

it.each([
  "settings",
  "judgeSettings",
  "researcherSettings",
  "researchSettings",
] as const)(
  "blocks complete or partial credential fields on save and reload of %s",
  (field) => {
    for (const settings of [
      '{"environment":{"ANTHROPIC_API_KEY":"example"}}',
      '{"environment":{"AWS_SECRET_ACCESS_KEY":"example',
      '{"nested":[{"api\\u004bey":"example"}]}',
      '{"environment":{"CUSTOM_\\u0054OKEN":"example',
      '{"environment":{"ANTHROPIC_API_KEY":"example"},"environment":{}}',
      '{"nested":{"environment":{"MYKEY":"example"}},"nested":{}}',
      '{"nested":{"auth\\u0054oken":"example"},"nested":{}}',
    ]) {
      const draft = { ...initialSetup(), [field]: settings };
      expect(() => encodeSetupDraft(draft, "agent", "")).toThrow(/credentials/);
      expect(
        decodeSetupDraft(
          JSON.stringify({ version: 1, section: "agent", source: "", draft }),
        ),
      ).toBeUndefined();
    }
  },
);
it("checks research mutation values recursively and permits public token limits", () => {
  for (const settings of [
    { apiKey: ["example"] },
    { authToken: ["example"] },
    { personalAccessTokenSecret: ["example"] },
    { nested: [{ tableauPersonalAccessTokenSecret: "example" }] },
    { personal_access_token: ["example"] },
    { PAT_VALUE: ["example"] },
    { AWS_BEARER_TOKEN_BEDROCK: ["example"] },
    { OPENAI_API_KEY: ["example"] },
    { ANTHROPIC_AUTH_TOKEN: ["example"] },
    { "Ocp-Apim-Subscription-Key": ["example"] },
    { " bearer_token ": ["example"] },
    { subscriptionKey: ["example"] },
    { environment: [{ ANTHROPIC_API_KEY: "example" }] },
    { nested: [{ refreshToken: "example" }] },
  ]) {
    const options = { searchSpace: { settings } };
    expect(() => researchOptions.parse(options)).toThrow(/credentials/);
    expect(() =>
      encodeSetupDraft(
        { ...initialSetup(), researchSettings: JSON.stringify(options) },
        "research",
        "",
      ),
    ).toThrow(/credentials/);
  }
  const researchSettings = JSON.stringify({
    searchSpace: {
      settings: {
        maxOutputTokens: [200],
        max_tokens: [200],
        tokenCount: [20],
        inputTokens: [200],
        personalAccessTokenName: ["label"],
        patName: ["label"],
        credentialReference: ["reference"],
        hasCredentials: [true],
        environment: [{ ENABLE_TOOL_SEARCH: "true" }],
      },
    },
  });
  const draft = {
    ...initialSetup(),
    researchSettings,
    settings: '{"maxOutputTokens":',
    researcherSettings: JSON.stringify({
      tokenLimit: 300,
      instructions: 'Show the field "authToken": as an example.',
    }),
  };
  expect(researchOptions.safeParse(JSON.parse(researchSettings)).success).toBe(
    true,
  );
  expect(
    decodeSetupDraft(encodeSetupDraft(draft, "research", ""))?.draft,
  ).toMatchObject(draft);
});
