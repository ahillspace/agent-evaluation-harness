import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, expect, vi } from "vitest";
import {
  fixtureAgent,
  fixtureRuntime,
} from "../../tests/fixtures/application.js";
import { createApplication } from "./application.js";

it("binds each assessment and retry key to one pass before judging, including after restart", async () => {
  const directory = await mkdtemp(join(tmpdir(), "assessment-replay-"));
  const judge = vi
    .fn(async () => ({ verdict: true }))
    .mockRejectedValueOnce(new Error("Unavailable"));
  const runtime = fixtureRuntime({ judge });
  const open = () => createApplication({ dataDirectory: directory, runtime });
  let app = await open();
  try {
    const bank = await app.execute("banks.create", {
      name: "Bank",
      questions: [{ id: "q", text: "Question", expected: 42 }],
    });
    const { run } = await app.execute("runs.launch", {
      bankRevisionId: bank.id,
      agent: fixtureAgent,
    });
    await app.waitForIdle();
    const input = {
      runId: run.id,
      name: "Grade",
      source: "llm" as const,
      judge: { enabled: true, agent: fixtureAgent },
      idempotencyKey: "same",
    };
    const create = () => app.execute<"runs.assess">("runs.assess", input);
    await expect(
      app.execute("runs.assess", { ...input, judge: undefined }),
    ).rejects.toMatchObject({ code: "invalid_input" });
    const [first, concurrent] = await Promise.all([
      create(),
      create(),
      expect(
        app.execute("runs.assess", { ...input, name: "Changed" }),
      ).rejects.toMatchObject({ code: "idempotency_conflict" }),
    ]);
    expect(concurrent.id).toBe(first.id);
    expect(first.coverage.errors).toBe(1);
    const request = {
      runId: run.id,
      passId: first.id,
      idempotencyKey: input.idempotencyKey,
    };
    const retry = () =>
      app.execute<"runs.retry-assessment">("runs.retry-assessment", request);
    const [child, duplicate] = await Promise.all([retry(), retry()]);
    expect(duplicate.id).toBe(child.id);
    expect(child.parentPassId).toBe(first.id);
    expect(child.coverage.correct).toBe(1);
    await app.close();
    app = await open();
    expect((await create()).id).toBe(first.id);
    expect(
      (await app.execute("runs.get", { runId: run.id }))
        .selectedAssessmentPassId,
    ).toBe(child.id);
    expect((await retry()).id).toBe(child.id);
    expect(judge).toHaveBeenCalledTimes(2);
    await expect(
      app.execute("runs.retry-assessment", { ...request, passId: child.id }),
    ).rejects.toMatchObject({ code: "idempotency_conflict" });
    const another = await app.execute<"runs.assess">("runs.assess", {
      ...input,
      idempotencyKey: "new",
    });
    const legacy = await app.execute<"runs.assess">("runs.assess", {
      ...input,
      idempotencyKey: undefined,
    });
    expect(new Set([first.id, child.id, another.id, legacy.id]).size).toBe(4);
    expect(judge).toHaveBeenCalledTimes(4);
  } finally {
    await app.close();
    await rm(directory, { recursive: true, force: true });
  }
});
