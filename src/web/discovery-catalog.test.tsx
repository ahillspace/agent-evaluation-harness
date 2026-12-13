import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { ModelFields } from "./model-fields.js";
import { discoveryExpectation, useRoleCatalog } from "./setup-discovery.js";
import { ToolCatalog } from "./tools.js";

const { resource } = vi.hoisted(() => ({ resource: vi.fn() }));
vi.mock("./api.js", () => ({ useResource: resource }));

it.each([
  ["offers gateway models before local discovery completes", undefined],
  [
    "hides retained suggestions after a failed gateway lookup",
    new Error("Lookup failed"),
  ],
] as const)("%s", (_, error) => {
  resource.mockReturnValue({
    error,
    data: { ok: true, resources: { models: [{ id: "gateway-model" }] } },
  });
  const connection = {
    id: "gateway",
    name: "Office",
    provider: "openai",
    settings: {},
    revision: "rotated",
    credentialFields: ["apiKey"],
    hasCredentials: true,
  };
  function Role() {
    const { catalog, error: lookupError } = useRoleCatalog(
      undefined,
      "codex",
      "gateway",
      "openai",
      true,
      discoveryExpectation(connection),
      2,
    );
    expect(lookupError).toBe(error);
    return (
      <ModelFields
        catalog={catalog}
        harness="codex"
        model="manual"
        onHarness={() => {}}
        onModel={() => {}}
      />
    );
  }
  const html = renderToStaticMarkup(<Role />);
  expect(html.includes('value="gateway-model"')).toBe(!error);
  expect(html).toContain('value="manual"');
  expect(html).not.toContain("Local account detected");
  expect(resource).toHaveBeenCalledWith(
    "connections.test",
    {
      connectionId: "gateway",
      expected: { provider: "openai", settings: {}, revision: "rotated" },
    },
    undefined,
    true,
    "2",
  );
});

it.each(["*", "tableau.*"])(
  "shows the effective selection for %s",
  (wildcard) => {
    const render = (selected: string[]) =>
      renderToStaticMarkup(
        <ToolCatalog
          tools={[{ name: "lookup" }, { name: "query" }]}
          selected={selected}
          onChange={() => {}}
        />,
      );
    const all = render([wildcard]);
    expect(all).toContain("All tools");
    expect(all.match(/checked=""/g)).toHaveLength(2);
    const mixed = render([wildcard, "lookup"]);
    expect(mixed).toContain("1 selected");
    expect(mixed.match(/checked=""/g)).toHaveLength(1);
  },
);
