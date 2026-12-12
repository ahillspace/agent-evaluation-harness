import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect, it, vi } from "vitest";
import {
  fixtureAgent,
  fixtureRuntime,
} from "../../tests/fixtures/application.js";
import { createApplication } from "./application.js";

it("keeps attempts scoped and indicates how to continue bounded history reads", async () => {
  const dataDirectory = await mkdtemp(join(tmpdir(), "aeh-observation-"));
  const marker = "large-transcript-" + "x".repeat(100_000);
  const runtime = fixtureRuntime({
    async execute({ onEvent }) {
      for (let i = 0; i < 5000; i++)
        onEvent({ type: "message", message: String(i) });
      return { answer: 42, text: "42", transcript: marker };
    },
  });
  const app = await createApplication({ dataDirectory, runtime });
  try {
    const bank = await app.execute("banks.create", {
      name: "Test",
      questions: [{ id: "q", text: "Value?", expected: 42 }],
    });
    const { run } = await app.execute("runs.launch", {
      bankRevisionId: bank.id,
      agent: fixtureAgent,
    });
    await app.waitForIdle();
    const runId = run.id;
    const full = await app.execute("runs.get", { runId });
    expect(full.events).toHaveLength(200);
    const scope = { runId, attemptId: full.attempts[0]!.id };
    const detail = await app.execute("runs.attempt", scope);
    expect(detail.events).toHaveLength(5000);
    expect(detail.nextEventCursor).toBe(detail.events.at(-1)!.sequence);
    const next = await app.execute("runs.attempt-events", {
      ...scope,
      cursor: detail.nextEventCursor,
    });
    expect(next.events.map((e) => e.type)).toEqual([
      "message",
      "answer.completed",
      "evaluation.completed",
    ]);
    await expect(
      app.execute("runs.attempt-events", { ...scope, runId: "another" }),
    ).rejects.toMatchObject({ code: "not_found" });
    await expect(
      app.execute("runs.attempt-events", { ...scope, attemptId: "missing" }),
    ).rejects.toMatchObject({ code: "not_found" });
    const parse = vi.spyOn(JSON, "parse");
    try {
      const end = await app.execute("runs.attempt-events", {
        ...scope,
        cursor: next.cursor,
      });
      expect(end).toEqual({ cursor: next.cursor, events: [] });
      expect(parse.mock.calls.some(([input]) => input.includes(marker))).toBe(
        false,
      );
    } finally {
      parse.mockRestore();
    }
    for (const op of ["runs.get", "runs.observe"] as const) {
      const snapshot = await app.execute(op, {
        runId,
        cursor: full.cursor,
        includeEvents: false,
      });
      expect(snapshot.events).toEqual([]);
      expect(snapshot.cursor).toBe(full.cursor);
      expect(snapshot.progress.completed).toBe(1);
    }
  } finally {
    await app.close();
    await rm(dataDirectory, { recursive: true, force: true });
  }
}, 30000);

it.each([
  ["empty", "", ""],
  ["short", "\0原因\0end", "\0原因\0end"],
  ["long", "🙂".repeat(998) + "\0漢tail", "🙂".repeat(998) + "\0漢"],
  ["four-byte boundary", "🙂".repeat(1001), "🙂".repeat(1000)],
])(
  "retains %s evaluation messages in event previews and full history",
  async (_, explanation, preview) => {
    const dataDirectory = await mkdtemp(join(tmpdir(), "aeh-event-"));
    const app = await createApplication({
      dataDirectory,
      runtime: fixtureRuntime(),
    });
    try {
      const bank = await app.execute("banks.create", {
        name: "Test",
        questions: [{ id: "q", text: "Value?", expected: 42 }],
        evaluator: {
          mode: "custom",
          code: `return {verdict:false, explanation:${JSON.stringify(explanation)}};`,
        },
      });
      const { run } = await app.execute("runs.launch", {
        bankRevisionId: bank.id,
        agent: fixtureAgent,
      });
      await app.waitForIdle();
      const runId = run.id;
      const view = await app.execute("runs.get", { runId });
      expect
        .soft(view.scoreSets[0]?.assessments[0]?.deterministic)
        .toMatchObject({
          status: "incorrect",
          explanation: [...explanation].slice(0, 300).join(""),
        });
      const page = await app.execute("runs.events", { runId });
      const full = await app.execute("runs.attempt-events", {
        runId,
        attemptId: view.attempts[0]!.id,
      });
      for (const [events, expected] of [
        [view.events, preview],
        [page.events, preview],
        [full.events, explanation],
      ] as const)
        expect
          .soft(events.find((e) => e.type === "evaluation.completed")?.message)
          .toBe(expected);
    } finally {
      await app.close();
      await rm(dataDirectory, { recursive: true, force: true });
    }
  },
);
