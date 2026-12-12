import { expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { RoleProvider, ModelFields } from "./model-fields.js";
import { initialSetup, createLaunch } from "./drafts.js";
import {
  changedSetupConnections,
  updateSetupConnection,
} from "./setup-discovery.js";
import { modelSettingsGuide } from "./json-guides.js";
import { validateModelSettings } from "../contracts/model-settings.js";
import type { ConnectionRecord } from "../contracts.js";

const connections: ConnectionRecord[] = [
  {
    id: "a",
    name: "Anthropic token",
    provider: "anthropic",
    settings: { authMode: "bearer" },
    credentialFields: ["apiKey"],
    hasCredentials: true,
  },
  {
    id: "b",
    name: "Company gateway",
    provider: "amazon-bedrock",
    settings: { authMode: "bearer", region: "us-west-2" },
    credentialFields: ["apiKey"],
    hasCredentials: true,
  },
];

it("offers subscription sign-in plus saved Anthropic and Bedrock credentials for Claude Code", () => {
  const html = renderToStaticMarkup(
    <RoleProvider
      label="Authentication"
      harness="claude"
      connections={connections}
      value=""
      onChange={() => {}}
    />,
  );
  expect(html).toContain("Subscription / local harness account");
  expect(html).toContain("Anthropic token");
  expect(html).toContain("Company gateway");
});
it("keeps Bedrock credentials away from harnesses that cannot use them", () => {
  const html = renderToStaticMarkup(
    <RoleProvider
      label="Authentication"
      harness="codex"
      connections={connections}
      value=""
      onChange={() => {}}
    />,
  );
  expect(html).not.toContain("Company gateway");
  expect(html).not.toContain("Anthropic token");
});
it("keeps unavailable credentials visible and never offers a subscription for direct Bedrock", () => {
  const html = renderToStaticMarkup(
    <RoleProvider
      label="Authentication"
      harness="bedrock"
      connections={connections}
      value="missing"
      onChange={() => {}}
    />,
  );
  expect(html).toContain("unavailable or incompatible");
  expect(html).toContain("Company gateway");
  expect(html).not.toContain("Subscription / local harness account");
});
it("lists supported harnesses before installation discovery", () => {
  const html = renderToStaticMarkup(
    <ModelFields
      harness="codex"
      model=""
      onHarness={() => {}}
      onModel={() => {}}
    />,
  );
  for (const label of [
    "OpenAI Codex",
    "Anthropic Claude Code",
    "OpenCode",
    "Amazon Bedrock Converse",
  ])
    expect(html).toContain(label);
});
it("documents Claude Code environment settings only for Claude Code", () => {
  const keys = (harness: string) =>
    modelSettingsGuide(harness).fields.map((field) => field.key);
  expect(keys("claude")).toContain("environment.ENABLE_TOOL_SEARCH");
  for (const harness of ["codex", "opencode", "bedrock"])
    expect(keys(harness).some((key) => key.startsWith("environment"))).toBe(
      false,
    );
});
it("explains tool search without hiding restricted MCP readers", () => {
  const field = modelSettingsGuide("claude").fields.find(
    (item) => item.key === "environment.ENABLE_TOOL_SEARCH",
  );
  expect(field?.description).toMatch(
    /ToolSearch alongside restricted MCP result and resource readers/,
  );
  expect(field?.description).toMatch(
    /false or unset keeps selected MCP tools upfront/i,
  );
});
it("all displayed model-setting examples satisfy the runtime contract", () => {
  for (const harness of ["codex", "claude", "opencode", "bedrock"])
    expect(() =>
      validateModelSettings(harness, modelSettingsGuide(harness).example),
    ).not.toThrow();
});
it("explains the Bedrock path when Claude Code uses a Bedrock connection", () => {
  const html = renderToStaticMarkup(
    <RoleProvider
      label="Authentication"
      harness="claude"
      connections={connections}
      value="b"
      onChange={() => {}}
    />,
  );
  expect(html).toContain("Runs Claude Code on Amazon Bedrock");
  expect(html).not.toContain("unavailable or incompatible");
});

it("shows partial discovery errors even when the harness is installed", () => {
  const html = renderToStaticMarkup(
    <ModelFields
      catalog={{
        harnesses: [
          {
            id: "opencode",
            available: true,
            error: "Model discovery failed",
            models: [],
            authenticated: true,
          },
        ],
      }}
      harness="opencode"
      model=""
      onHarness={() => {}}
      onModel={() => {}}
    />,
  );
  expect(html).toContain("Local account detected");
  expect(html).toContain("Model discovery failed");
});

it("detects changed endpoints and adopts only an explicitly selected current connection", () => {
  const previous = {
    connectionId: "a",
    provider: "anthropic",
    settings: { baseUrl: "https://old.example" },
    credentialFields: ["apiKey"],
  };
  const draft = {
    ...initialSetup(),
    bankRevisionId: "bank",
    harness: "claude",
    model: "manual",
    providerConnectionId: "a",
    providerConnectionProvider: "anthropic",
    originalConnections: [previous],
  };
  expect(changedSetupConnections(draft, connections)).toEqual([connections[0]]);
  expect(
    changedSetupConnections(
      { ...draft, providerConnectionId: "" },
      connections,
    ),
  ).toEqual([]);
  const updated = updateSetupConnection(draft, connections[0]!);
  expect(changedSetupConnections(updated, connections)).toEqual([]);
  expect(createLaunch(updated).target).toMatchObject({
    agent: {
      model: "manual",
      connections: [{ connectionId: "a", settings: connections[0]!.settings }],
    },
  });
  expect(draft.originalConnections[0]!.settings).toEqual({
    baseUrl: "https://old.example",
  });
});
