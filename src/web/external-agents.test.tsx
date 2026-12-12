import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import type { ExternalTargetConfig, Json } from "../contracts.js";
import { httpTargetSchema } from "../contracts/http-target.js";
import { initialSetup } from "./drafts.js";
import { encodeSetupDraft, decodeSetupDraft } from "./setup-draft.js";
import { ExternalAgentEditor } from "./external-agents.js";

const endpoint = "https://example.com";
const makeTarget = (configuration: Json): ExternalTargetConfig => ({
  kind: "external",
  adapterId: "http",
  adapterVersion: 1,
  name: "Test",
  configuration,
});
it.for([null, [null], false, 0, "plain"])(
  "opens the original HTTP body %j as valid JSON",
  (body) => {
    const target = makeTarget({
      endpoint,
      body,
      bindings: Array.isArray(body)
        ? [{ source: "question", pointer: "/0" }]
        : [],
    });
    const html = renderToStaticMarkup(
      <ExternalAgentEditor initialTarget={target} onSaved={() => {}} />,
    );
    const textarea = html.match(
      /<textarea aria-label="Request body template".*?<\/textarea>/s,
    )?.[0];
    expect(textarea).toContain('aria-invalid="false"');
    expect(textarea).toContain(
      ">" +
        JSON.stringify(body, null, 2).replaceAll('"', "&quot;") +
        "</textarea>",
    );
  },
);

it("blocks inline authentication in configurations and setup drafts", () => {
  const invalid: Json[] = [
    { endpoint: endpoint + "?key=marker" },
    { endpoint: endpoint + "?SIG=marker" },
    { endpoint, body: { nested: [{ apiKey: "marker" }] }, bindings: [] },
    { endpoint, body: { headers: { "X-API-Key": "marker" } }, bindings: [] },
    { endpoint, body: { subscriptionKey: "marker" }, bindings: [] },
    { endpoint, body: { bearerToken: "marker" }, bindings: [] },
    { endpoint, body: { authToken: "marker" }, bindings: [] },
    { endpoint, body: { signature: "marker" }, bindings: [] },
    { endpoint, body: { accessKey: "marker" }, bindings: [] },
    { endpoint, body: { auth: { access_token: "marker" } }, bindings: [] },
  ];
  for (const config of invalid) {
    const target = makeTarget(config);
    const draft = { ...initialSetup(), externalTarget: target };
    expect(httpTargetSchema.safeParse(target.configuration).success).toBe(
      false,
    );
    expect(() => encodeSetupDraft(draft, "agent", "")).toThrow();
    expect(
      decodeSetupDraft(
        JSON.stringify({ version: 1, draft, section: "agent", source: "" }),
      ),
    ).toBeUndefined();
  }
  const valid = {
    endpoint: endpoint + "?tenant=public",
    body: {
      credentialReference: "selector",
      "X-API-Key": null,
      token: null,
      max_tokens: 500,
    },
    bindings: [
      { source: "question", pointer: "/token" },
      { source: "context", pointer: "/X-API-Key" },
    ],
  };
  expect(httpTargetSchema.parse(valid).body).toEqual(valid.body);
  const draft = { ...initialSetup(), externalTarget: makeTarget(valid) };
  expect(
    decodeSetupDraft(encodeSetupDraft(draft, "agent", ""))?.draft
      .externalTarget,
  ).toEqual(draft.externalTarget);
});
it.each([
  "Ocp-Apim-Subscription-Key",
  "Subscription-Key",
  "X-Access-Key",
  "X-Token-Id",
])(
  "accepts %s as an API key header but blocks inline query and header values",
  (header) => {
    const authentication = {
      kind: "api-key",
      header,
      credentialReference: "saved-reference",
    };
    expect(
      httpTargetSchema.parse({
        endpoint,
        authentication,
        headers: { "X-Deployment": "public" },
      }).authentication,
    ).toEqual(authentication);
    const query = new URL(endpoint);
    query.searchParams.set(header, "marker");
    const invalid: Json[] = [
      { endpoint, headers: { [header]: "marker" } },
      { endpoint: query.href },
    ];
    for (const config of invalid) {
      expect(httpTargetSchema.safeParse(config).success).toBe(false);
      const externalTarget = makeTarget(config);
      expect(() =>
        encodeSetupDraft({ ...initialSetup(), externalTarget }, "agent", ""),
      ).toThrow();
    }
  },
);

it("rejects invalid header values and transport controlled headers before publication", () => {
  expect(
    httpTargetSchema.safeParse({
      endpoint,
      authentication: {
        kind: "api-key",
        header: "__proto__",
        credentialReference: "test",
      },
    }).success,
  ).toBe(false);
  for (const headers of [
    { "X-Mode": "test😀" },
    { "X-Mode": "value " },
    { Expect: "100-continue" },
    { "X-Deployment": "public", "x-deployment": "duplicate" },
  ]) {
    expect(httpTargetSchema.safeParse({ endpoint, headers }).success).toBe(
      false,
    );
  }
});

it("presents a registered reference as unverified until use", () => {
  const target = makeTarget({
    endpoint,
    authentication: { kind: "bearer", credentialReference: "registered" },
  });
  const html = renderToStaticMarkup(
    <ExternalAgentEditor
      record={{ id: "item", name: "Agent", target, hasCredentials: true }}
      onSaved={() => {}}
    />,
  );
  expect(html).toContain("Saved reference, checked on use");
});
