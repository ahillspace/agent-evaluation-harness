import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { it, expect, vi } from "vitest";
import {
  fixtureRuntime,
  fixtureAgent as agent,
} from "../../tests/fixtures/application.js";
import { createApplication } from "./application.js";

it("reads parent controls and workspace history without decoding saved researcher transcripts", async () => {
  const dataDirectory = await mkdtemp(join(tmpdir(), "aeh-research-summary-"));
  const transcript = "saved-research-" + "x".repeat(150_000);
  let started!: () => void, finish!: () => void;
  const ready = new Promise<void>((resolve) => {
    started = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const runtime = fixtureRuntime({
    async researcher() {
      started();
      await gate;
      return {
        conversationId: "fixture",
        message: "Done",
        control: "stop",
        transcript,
      };
    },
  });
  const open = () => createApplication({ dataDirectory, runtime });
  let app = await open();
  try {
    const bank = await app.execute("banks.create", {
      name: "Bank",
      questions: [{ id: "q", text: "Value?", expected: 42 }],
    });
    const { session } = await app.execute("research.launch", {
      name: "Inspection",
      baseline: { bankRevisionId: bank.id, agent },
      researcher: agent,
      objective: "Check",
    });
    const sessionId = session.id,
      runId = session.baselineRunId;
    await ready;
    await app.execute("research.control", { sessionId, action: "pause" });
    finish();
    await app.waitForIdle();
    const parse = vi.spyOn(JSON, "parse");
    const assertSummary = (operation: string) => {
      const decoded = parse.mock.calls.filter(([value]) =>
        value.includes(transcript),
      ).length;
      expect.soft(decoded, operation).toBe(0);
      parse.mockClear();
    };
    try {
      const child = await app.execute("runs.observe", { runId });
      expect(child.run.status).toBe("completed");
      expect(child.controllingJob).toEqual({
        kind: "research",
        id: sessionId,
        status: "paused",
        allowedActions: ["resume", "cancel"],
      });
      assertSummary("runs.observe");
      const workspace = await app.execute("workspace.get", {});
      expect(workspace.researchSessions).toEqual([
        {
          id: sessionId,
          name: "Inspection",
          status: "paused",
          bestRunId: runId,
          currentRunId: runId,
          createdAt: session.createdAt,
        },
      ]);
      assertSummary("workspace.get");
      await app.execute("research.control", { sessionId, action: "resume" });
      await app.waitForIdle();
      await app.close();
      parse.mockClear();
      app = await open();
      assertSummary("reopen completed session");
      const reopened = await app.execute("runs.get", { runId });
      expect(reopened.controllingJob?.status).toBe("completed");
      assertSummary("runs.get");
      const summary = await app.execute("research.get", { sessionId });
      expect(summary.session.turns[0]?.output.message).toBe("Done");
      assertSummary("research.get");
    } finally {
      parse.mockRestore();
    }
    const turn = await app.execute("research.turn", { sessionId, index: 0 });
    expect(turn.output.transcript).toBe(transcript);
  } finally {
    finish();
    await app.close();
    await rm(dataDirectory, { recursive: true, force: true });
  }
});
