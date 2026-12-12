import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { ExternalCatalog, useTargetSaving } from "./external-catalog.js";
import { ExternalAgentPicker } from "./external-agents.js";

const resource = vi.hoisted(() => vi.fn());
vi.mock("./api.js", () => ({ useResource: resource }));

function picker() {
  return renderToStaticMarkup(
    <ExternalAgentPicker
      target={{
        kind: "external",
        name: "First",
        adapterId: "http",
        adapterVersion: 1,
        configuration: { endpoint: "https://fixture.invalid/" },
      }}
      onChange={() => {}}
    />,
  );
}

it("allows Add but waits for a catalog match before editing a frozen selection", () => {
  resource.mockReturnValue({ data: null });
  const loading = picker();
  expect(loading).toMatch(/<button[^>]*disabled[^>]*>Edit external agent</);
  expect(loading).toMatch(/<button(?![^>]*disabled)[^>]*>Add external agent</);
});

it("allows editing a frozen selection after the catalog confirms no match", () => {
  resource.mockReturnValue({ data: [] });
  const loaded = picker();
  expect(loaded).toMatch(/<button(?![^>]*disabled)[^>]*>Edit external agent</);
  expect(loaded).toContain(">Add external agent<");
});

it("does not offer stale catalog versions during the refresh after a save", () => {
  resource.mockReturnValue({ data: [], stale: true });
  const html = picker();
  expect(html).toMatch(/<select[^>]*aria-label="External agent"[^>]*disabled/);
  expect(html).toMatch(/<button[^>]*disabled[^>]*>Edit external agent</);
});

it("keeps a different agent available while a saved record is pending across editor remounts", () => {
  const target = {
    kind: "external" as const,
    name: "Alpha",
    adapterId: "http",
    adapterVersion: 1,
    configuration: { endpoint: "https://fixture.invalid/a" },
  };
  const alpha = { id: "alpha", name: "Alpha", target };
  const beta = {
    id: "beta",
    name: "Beta",
    target: {
      ...target,
      name: "Beta",
      configuration: { endpoint: "https://fixture.invalid/b" },
    },
  };
  resource.mockReturnValue({ data: [alpha, beta], stale: false });
  function Selection() {
    expect(useTargetSaving(structuredClone(alpha.target))).toBe(true);
    expect(useTargetSaving(beta.target)).toBe(false);
    return <ExternalAgentPicker target={beta.target} onChange={() => {}} />;
  }
  const html = renderToStaticMarkup(
    <ExternalCatalog.Provider
      value={{ state: { revision: 1, pending: [alpha] }, update: vi.fn() }}
    >
      <Selection />
    </ExternalCatalog.Provider>,
  );
  expect(html).toMatch(/<option[^>]*value="alpha"[^>]*disabled/);
  expect(html).toMatch(
    /<option(?![^>]*disabled)[^>]*value="beta"[^>]*selected/,
  );
  expect(html).toMatch(
    /<select(?![^>]*disabled)[^>]*aria-label="External agent"/,
  );
});
