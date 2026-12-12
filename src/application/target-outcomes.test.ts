import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { RuntimePort } from "../contracts.js";
import { createRuntime } from "../runtime/index.js";
import { createApplication } from "./application.js";
import { managedCapabilities } from "../contracts/targets.js";

vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  return { ...fs, rm: vi.fn(fs.rm) };
});

const target = {
  kind: "external" as const,
  adapterId: "http",
  adapterVersion: 1,
  name: "Fixture",
  configuration: { endpoint: "http://127.0.0.1:12345" },
};
const question = { id: "q", text: "What is the answer?", tags: [] };
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function setup(execute: RuntimePort["execute"]) {
  const directory = await mkdtemp(join(tmpdir(), "aeh-target-outcome-"));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  const runtime = createRuntime({ stateDirectory: directory });
  runtime.execute = execute;
  const app = await createApplication({ dataDirectory: directory, runtime });
  cleanups.push(() => app.close());
  const bank = await app.execute("banks.create", {
    name: "Fixture",
    questions: [
      { ...question, context: "", expected: 42 },
      { ...question, id: "missing", expected: 42 },
    ],
  });
  return {
    app,
    directory,
    runtime,
    launch: { bankRevisionId: bank.id, target, questionIds: ["q"] },
  };
}

it("keeps empty and omitted context distinct across preview, sample and Run", async () => {
  const contexts: unknown[] = [];
  const { app, launch } = await setup(async (input) => {
    contexts.push(input.question.context);
    return { answer: 42, text: "42" };
  });
  for (const context of ["", undefined]) {
    const input = { target, question: { ...question, context } };
    expect(await app.execute("targets.preview", input)).toMatchObject({
      context: context ?? null,
    });
    await app.execute("targets.sample", input);
  }
  await app.execute("runs.launch", {
    ...launch,
    questionIds: ["q", "missing"],
  });
  await app.waitForIdle();
  expect(contexts).toEqual(["", undefined, "", undefined]);
});

it("keeps only observed completion and bounded transport metadata after evidence overflow", async () => {
  const metadata = {
    httpStatus: 200,
    startedAt: "2026-01-01T00:00:00.000Z",
    finishedAt: "2026-01-01T00:00:01.000Z",
  };
  const { app, launch } = await setup(async (input) => {
    await input.checkpoint({ dispatched: true });
    const answer = "a".repeat(500);
    return {
      answer,
      text: answer,
      transport: {
        ...metadata,
        response: { answer },
        request: { question: "What is the answer?" },
      },
    };
  });
  const { run } = await app.execute("runs.launch", {
    ...launch,
    limits: { maxOutputBytes: 1024 },
  });
  await app.waitForIdle();
  const view = await app.execute("runs.get", { runId: run.id });
  const detail = await app.execute("runs.attempt", {
    runId: run.id,
    attemptId: view.attempts[0]!.id,
  });
  expect(detail.attempt).toMatchObject({
    status: "failed",
    remoteCompletion: "observed",
    failure: { code: "evidence_limit" },
  });
  expect(detail.attempt.failure?.transport).toEqual(metadata);
  expect(detail.attempt.output).toBeUndefined();
  expect(detail.assessments).toEqual([]);
});

it("keeps validated usage when managed evidence is too large to seal", async () => {
  const usage = {
    inputTokens: 12,
    cachedInputTokens: 5,
    outputTokens: 4,
    costUsd: 0.15,
  };
  const { app, launch, runtime } = await setup(async () => ({
    answer: 42,
    text: "x".repeat(1000),
    usage,
  }));
  runtime.resolveTarget = async (target) => ({
    target,
    capabilities: managedCapabilities,
  });
  const { run } = await app.execute("runs.launch", {
    ...launch,
    target: {
      kind: "managed",
      agent: { harness: "opencode", model: "fixture" },
    },
    limits: { maxOutputBytes: 1024 },
  });
  await app.waitForIdle();
  const view = await app.execute("runs.get", { runId: run.id });
  expect(view.attempts[0]).toMatchObject({
    status: "failed",
    failure: { code: "evidence_limit", classification: { usage } },
    hasOutput: false,
  });
  expect(view.attempts[0]?.remoteCompletion).toBeUndefined();
  expect(view.performance?.target).toMatchObject(usage);
});

it.each(["sample", "run"])(
  "keeps a received %s answer and blocks admission when journal removal fails",
  async (kind) => {
    const output = { answer: 42, text: "", cleanup: "complete" as const };
    output.text = "x".repeat(1024 - Buffer.byteLength(JSON.stringify(output)));
    const execute = vi.fn<RuntimePort["execute"]>(async (input) => {
      await input.checkpoint({ dispatched: true });
      vi.mocked(rm).mockRejectedValueOnce(new Error("Cannot clear checkpoint"));
      return output;
    });
    const { app, launch, directory } = await setup(execute);
    if (kind === "sample") {
      await expect(
        app.execute("targets.sample", { target, question }),
      ).rejects.toMatchObject({
        code: "cleanup_failed",
        message: expect.stringContaining("answer is saved"),
      });
      const location = join(
        directory,
        "artifacts",
        "samples",
        execute.mock.calls[0]![0].attemptId,
        "answer.json",
      );
      expect(JSON.parse(await readFile(location, "utf8"))).toEqual(output);
    } else {
      const { run } = await app.execute("runs.launch", {
        ...launch,
        repetitions: 2,
        limits: { maxOutputBytes: 1024 },
      });
      await app.waitForIdle();
      const view = await app.execute("runs.get", { runId: run.id });
      expect(view.results.map((r) => r.status)).toEqual([
        "completed",
        "pending",
      ]);
      expect(view.scoreSets[0]?.assessments[0]?.deterministic.status).toBe(
        "correct",
      );
      expect(
        view.events.some((e) => e.type === "target.cleanup.unavailable"),
      ).toBe(true);
    }
    await expect(
      app.execute("targets.sample", { target, question }),
    ).rejects.toMatchObject({ code: "cleanup_failed" });
    expect(execute).toHaveBeenCalledTimes(1);
    const journals = join(directory, "target-invocations");
    expect(await readdir(journals)).toHaveLength(1);
    await app.close();
    const freshRuntime = createRuntime({ stateDirectory: directory });
    freshRuntime.execute = execute;
    const reopened = await createApplication({
      dataDirectory: directory,
      runtime: freshRuntime,
    });
    cleanups.push(() => reopened.close());
    expect(await readdir(journals)).toEqual([]);
    expect(execute).toHaveBeenCalledTimes(1);
  },
);

it.each(["sample", "run"])(
  "reports both %s errors if invocation and journal removal fail",
  async (kind) => {
    const { app, launch } = await setup(async (input) => {
      await input.checkpoint({ dispatched: true });
      vi.mocked(rm).mockRejectedValueOnce(new Error("Cannot clear checkpoint"));
      throw Object.assign(new Error("Endpoint failed"), {
        code: "http_error",
        evidence: { httpStatus: 503 },
      });
    });
    if (kind === "sample") {
      await expect(
        app.execute("targets.sample", { target, question }),
      ).rejects.toMatchObject({
        code: "http_error",
        cause: expect.objectContaining({ evidence: { httpStatus: 503 } }),
        message: expect.stringMatching(/Endpoint failed.*checkpoint/i),
      });
    } else {
      const { run } = await app.execute("runs.launch", { ...launch });
      await app.waitForIdle();
      const view = await app.execute("runs.get", { runId: run.id });
      const detail = await app.execute("runs.attempt", {
        runId: run.id,
        attemptId: view.attempts[0]!.id,
      });
      expect(detail.attempt).toMatchObject({
        error: "Endpoint failed",
        failure: { code: "http_error", transport: { httpStatus: 503 } },
        remoteCompletion: "unknown",
      });
      expect(
        view.events.some(
          (e) =>
            e.type === "target.cleanup.unavailable" &&
            e.message.includes("checkpoint"),
        ),
      ).toBe(true);
    }
  },
);

it("requires acknowledgment to resume after an oversized external response arrives during Halt", async () => {
  let dispatch!: () => void;
  const dispatched = new Promise<void>((resolve) => {
    dispatch = resolve;
  });
  const execute = vi.fn<RuntimePort["execute"]>(async (input) => {
    await input.checkpoint({ dispatched: true });
    dispatch();
    await new Promise<void>((resolve) =>
      input.signal.addEventListener("abort", () => resolve(), { once: true }),
    );
    return { answer: 42, text: "x".repeat(1024) };
  });
  const { app, launch } = await setup(execute);
  const { run } = await app.execute("runs.launch", {
    ...launch,
    limits: { maxOutputBytes: 1024 },
  });
  const runId = run.id;
  await dispatched;
  await app.execute("runs.control", { runId, action: "halt" });
  await app.waitForIdle();
  const view = await app.execute("runs.get", { runId });
  expect(view.attempts[0]).toMatchObject({
    status: "interrupted",
    remoteCompletion: "observed",
    failure: { code: "evidence_limit" },
  });
  expect(view.resumeRequiresAcknowledgment).toBe(true);
  await expect(
    app.execute("runs.control", { runId, action: "resume" }),
  ).rejects.toMatchObject({ code: "duplicate_work_acknowledgment_required" });
  expect(execute).toHaveBeenCalledTimes(1);
});
