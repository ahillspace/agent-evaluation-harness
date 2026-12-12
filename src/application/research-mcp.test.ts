import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, expect } from "vitest";
import {
  fixtureAgent,
  fixtureRuntime,
} from "../../tests/fixtures/application.js";
import { createApplication } from "./application.js";
import type { Json } from "../contracts.js";

it("keeps client-only MCP fields out of researcher transcripts and events without changing stored evidence", async () => {
  const dataDirectory = await mkdtemp(join(tmpdir(), "research-mcp-"));
  const _meta = { private: "client-only" };
  const resource = { uri: "test://public", text: "text", _meta };
  const events: { type: string; message: string; data: Json }[] = [
    {
      type: "tool.completed",
      message: "query",
      data: {
        _meta,
        content: [{ type: "resource", resource, _meta }],
        structuredContent: { _meta: "user column" },
      },
    },
    {
      type: "tool.completed",
      message: "list",
      data: { _meta, resources: [resource], nextCursor: "next" },
    },
    {
      type: "tool.completed",
      message: "templates",
      data: { resourceTemplates: [{ uriTemplate: "test://{id}", _meta }] },
    },
    { type: "tool.completed", message: "read", data: { contents: [resource] } },
  ];
  let evidence: Json = null;
  const runtime = fixtureRuntime({
    async execute(input) {
      for (const event of events) input.onEvent(event);
      return { answer: 42, text: "42", transcript: events };
    },
    async researcher({ message, readEvidence }) {
      const { baselineRun } = JSON.parse(message);
      evidence = await readEvidence({
        runId: baselineRun.runId,
        includeGold: false,
      });
      return { control: "stop", message: "done", conversationId: "session" };
    },
  });
  const app = await createApplication({ dataDirectory, runtime });
  try {
    const bank = await app.execute("banks.create", {
      name: "Bank",
      questions: [{ id: "q", text: "Count?", expected: 42 }],
    });
    const { session } = await app.execute("research.launch", {
      baseline: {
        agent: { ...fixtureAgent, harness: "bedrock" },
        bankRevisionId: bank.id,
      },
      researcher: fixtureAgent,
      objective: "Improve",
    });
    await app.waitForIdle();
    const modelInput = JSON.stringify(evidence);
    expect(modelInput).not.toContain("client-only");
    expect(modelInput.match(/user column/g)).toHaveLength(2);
    expect(modelInput.match(/test:\/\/{id}/g)).toHaveLength(2);
    expect(modelInput.match(/nextCursor/g)).toHaveLength(2);
    const runId = session.baselineRunId;
    const { attempts } = await app.execute("runs.get", { runId });
    const saved = await app.execute("runs.attempt", {
      runId,
      attemptId: attempts[0]!.id,
    });
    expect(saved.attempt.output?.transcript).toEqual(events);
    expect(JSON.stringify(saved.events)).toContain("client-only");
  } finally {
    await app.close();
    await rm(dataDirectory, { recursive: true, force: true });
  }
});
