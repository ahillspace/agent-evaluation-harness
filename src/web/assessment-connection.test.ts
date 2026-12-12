import { expect, it } from "vitest";
import type { ConnectionRecord } from "../contracts.js";
import {
  changedConnections,
  currentBindings,
  selectJudgeConnection,
} from "./setup-discovery.js";

const gateway: ConnectionRecord = {
  id: "gateway",
  name: "Office",
  provider: "openai",
  settings: { baseUrl: "https://first.invalid/v1", authMode: "api-key" },
  credentialFields: ["apiKey"],
  hasCredentials: true,
};
const updated = {
  ...gateway,
  settings: { ...gateway.settings, baseUrl: "https://second.invalid/v1" },
};

it("preserves a judge's public gateway until the replacement is reviewed", () => {
  const selected = selectJudgeConnection([], gateway.id, [gateway]);
  expect(selected[0]?.settings).toEqual(gateway.settings);
  expect(
    changedConnections(selected, [
      { ...gateway, name: "Renamed" },
      { ...updated, id: "other" },
    ]),
  ).toEqual([]);
  expect(changedConnections(selected, [updated])).toEqual([updated]);
  expect(selectJudgeConnection(selected, gateway.id, [updated])).toEqual(
    selected,
  );
  const accepted = currentBindings(selected, updated);
  expect(changedConnections(accepted, [updated])).toEqual([]);
  expect(accepted[0]?.settings).toEqual(updated.settings);
  expect(selected[0]?.settings).toEqual(gateway.settings);
  expect(selectJudgeConnection(accepted, "", [updated])).toEqual([]);
});

it("requires review when the saved judge did not record gateway settings", () => {
  const original = [
    {
      connectionId: gateway.id,
      provider: gateway.provider,
      settings: {},
      credentialFields: [],
    },
  ];
  expect(changedConnections(original, [gateway])).toEqual([gateway]);
  expect(
    changedConnections(currentBindings(original, gateway), [gateway]),
  ).toEqual([]);
  expect(original[0]?.settings).toEqual({});
});
