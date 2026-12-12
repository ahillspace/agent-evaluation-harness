import { describe, expect, it } from "vitest";
import { validateModelSettings } from "./model-settings.js";
import { supportsProvider } from "./harnesses.js";

it.each([
  ["bedrock", "example"],
  ["opencode", "amazon-bedrock/example"],
])("enforces the Converse temperature range through %s", (harness, model) => {
  for (const temperature of [0, 1])
    expect(
      validateModelSettings(harness, { temperature }, model).temperature,
    ).toBe(temperature);
  for (const temperature of [1.01, 2])
    expect(() =>
      validateModelSettings(harness, { temperature }, model),
    ).toThrow("0 to 1");
});

it("preserves the wider OpenCode range outside the Bedrock provider", () => {
  for (const model of [
    undefined,
    "openai/example",
    "anthropic/example",
    "openrouter/amazon-bedrock/example",
  ])
    expect(
      validateModelSettings("opencode", { temperature: 2 }, model).temperature,
    ).toBe(2);
});

it("lets Claude Code use either an Anthropic or an Amazon Bedrock connection", () => {
  expect(supportsProvider("claude", "anthropic")).toBe(true);
  expect(supportsProvider("claude", "amazon-bedrock")).toBe(true);
  expect(supportsProvider("claude", "openai")).toBe(false);
  expect(supportsProvider("claude", "openrouter")).toBe(false);
  expect(supportsProvider("codex", "amazon-bedrock")).toBe(false);
});

describe("Claude Code environment settings", () => {
  it("accepts every documented tool search value", () => {
    for (const value of [
      "true",
      "false",
      "auto",
      "auto:0",
      "auto:5",
      "auto:100",
    ])
      expect(
        validateModelSettings("claude", {
          environment: { ENABLE_TOOL_SEARCH: value },
        }).environment,
      ).toEqual({ ENABLE_TOOL_SEARCH: value });
  });
  it("accepts the other documented non-secret toggles", () => {
    expect(
      validateModelSettings("claude", {
        maxTurns: 10,
        environment: {
          DISABLE_PROMPT_CACHING: "1",
          CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: "1",
        },
      }).environment,
    ).toEqual({
      DISABLE_PROMPT_CACHING: "1",
      CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: "1",
    });
  });
  it("rejects undocumented tool search values", () => {
    for (const value of [
      "TRUE",
      "on",
      "1",
      "auto:101",
      "auto:-1",
      "auto:5.5",
      "",
    ])
      expect(() =>
        validateModelSettings("claude", {
          environment: { ENABLE_TOOL_SEARCH: value },
        }),
      ).toThrow(/ENABLE_TOOL_SEARCH must be true, false, auto, or auto:N/);
  });
  it("rejects values other than 1 for flag toggles", () => {
    expect(() =>
      validateModelSettings("claude", {
        environment: { DISABLE_PROMPT_CACHING: "0" },
      }),
    ).toThrow(/DISABLE_PROMPT_CACHING must be 1/);
  });
  it("rejects names that look like credentials", () => {
    for (const name of [
      "MY_API_KEY",
      "GATEWAY_TOKEN",
      "CLIENT_SECRET",
      "DB_PASSWORD",
      "SERVICE_CREDENTIALS",
    ])
      expect(() =>
        validateModelSettings("claude", { environment: { [name]: "value" } }),
      ).toThrow(/credential.*Settings connections/i);
  });
  it("rejects harness-owned and process-safety variables", () => {
    for (const name of [
      "PATH",
      "HOME",
      "NODE_OPTIONS",
      "ANTHROPIC_BASE_URL",
      "ANTHROPIC_MODEL",
      "AWS_REGION",
      "CLAUDE_CODE_USE_BEDROCK",
      "AEH_MCP_BINDING_0",
    ])
      expect(() =>
        validateModelSettings("claude", { environment: { [name]: "1" } }),
      ).toThrow(/controlled by the harness/);
  });
  it("rejects undocumented names and lists the supported ones", () => {
    expect(() =>
      validateModelSettings("claude", {
        environment: { MCP_TIMEOUT: "30000" },
      }),
    ).toThrow(
      /MCP_TIMEOUT is not a supported Claude Code environment setting\. Use ENABLE_TOOL_SEARCH, DISABLE_PROMPT_CACHING, or CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS\./,
    );
  });
  it("rejects non-string values", () => {
    expect(() =>
      validateModelSettings("claude", {
        environment: { ENABLE_TOOL_SEARCH: false },
      }),
    ).toThrow();
  });
  it("applies only to the Claude Code harness", () => {
    for (const harness of ["codex", "opencode", "bedrock"])
      expect(() =>
        validateModelSettings(harness, {
          environment: { ENABLE_TOOL_SEARCH: "false" },
        }),
      ).toThrow(`${harness} does not support environment settings`);
  });
});

it("accepts an explicit Codex tool-calling mode without changing historical defaults", () => {
  expect(validateModelSettings("codex", {}).codeMode).toBeUndefined();
  expect(validateModelSettings("codex", { codeMode: false }).codeMode).toBe(
    false,
  );
  expect(validateModelSettings("codex", { codeMode: true }).codeMode).toBe(
    true,
  );
  expect(() => validateModelSettings("codex", { codeMode: "false" })).toThrow();
  for (const harness of ["claude", "opencode", "bedrock"])
    expect(() => validateModelSettings(harness, { codeMode: false })).toThrow(
      "codeMode is supported only by Codex",
    );
});
