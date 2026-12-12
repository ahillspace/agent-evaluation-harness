import { describe, expect, it } from "vitest";
import { credentialModels } from "./setup-discovery.js";

describe("credential-specific model discovery", () => {
  it("uses provider-prefixed IDs only for OpenCode and retains display names", () => {
    const resources = {
      models: [{ id: "anthropic/claude-test", name: "Claude test" }],
    };
    expect(
      credentialModels(resources, "opencode", "openrouter").models,
    ).toEqual([
      {
        id: "openrouter/anthropic/claude-test",
        name: "Claude test",
        provider: "openrouter",
      },
    ]);
    expect(
      credentialModels(resources, "codex", "openrouter").models[0]?.id,
    ).toBe("anthropic/claude-test");
  });
  it("keeps raw gateway IDs distinct when they start with the provider name", () => {
    expect(
      credentialModels(
        { models: [{ id: "auto" }, { id: "openrouter/auto" }] },
        "opencode",
        "openrouter",
      ).models.map((model) => model.id),
    ).toEqual(["openrouter/auto", "openrouter/openrouter/auto"]);
  });
  it("keeps unavailable or malformed catalogs empty without inventing model IDs", () => {
    expect(credentialModels(undefined, "claude", "anthropic").models).toEqual(
      [],
    );
    expect(
      credentialModels(
        { models: [null, { name: "missing ID" }, 5] },
        "codex",
        "openai",
      ).models,
    ).toEqual([]);
  });
});

it("checks the full provider-qualified model ID before offering an OpenCode option", () => {
  const valid = "x".repeat(290);
  const result = credentialModels(
    {
      models: [
        { id: valid },
        { id: valid + "x" },
        { id: "nested/" },
        { id: "nested/model" },
      ],
    },
    "opencode",
    "anthropic",
  );
  expect(result.models.map((model) => model.id)).toEqual([
    "anthropic/" + valid,
    "anthropic/nested/model",
  ]);
  expect(result.omitted).toBe(2);
});
