import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { createApplication } from "../../src/application/application.js";
import { createRuntime } from "../../src/runtime/index.js";
import { PosixProcessDriver } from "../../src/runtime/processes/posix.js";
import { WindowsProcessDriver } from "../../src/runtime/processes/windows.js";
import { ProcessSupervisor } from "../../src/runtime/process-supervisor.js";
import { fixtureAgent, fixtureRuntime } from "../fixtures/application.js";
import { supportedVersion } from "../fixtures/harness-version.js";

const agent = {
  ...fixtureAgent,
  harness: "opencode" as const,
  model: "openai/fixture",
};
const finish = (messageID: string) => ({
  type: "step_finish",
  part: {
    id: "step-" + messageID,
    messageID,
    tokens: {
      input: 10,
      output: 3,
      reasoning: 0,
      cache: { read: 9, write: 7 },
    },
    cost: 0.1,
  },
});

async function setup(packets: object[], tail = Buffer.alloc(0)) {
  const dataDirectory = await mkdtemp(join(tmpdir(), "aeh-opencode-limits-"));
  const local = createRuntime({ stateDirectory: dataDirectory });
  const runtime = fixtureRuntime({
    execute: local.execute.bind(local),
    close: local.close.bind(local),
  });
  const app = await createApplication({ dataDirectory, runtime });
  const lines = packets
    .map((packet) => JSON.stringify({ sessionID: "fixture", ...packet }) + "\n")
    .join("");
  const output = Buffer.concat([Buffer.from(lines), tail]).toString("base64");
  const run = ProcessSupervisor.prototype.run;
  const spy = vi
    .spyOn(ProcessSupervisor.prototype, "run")
    .mockImplementation(function (this: ProcessSupervisor, spec) {
      if (spec.args[0] === "--version")
        return Promise.resolve(supportedVersion);
      return run.call(this, {
        ...spec,
        executable: process.execPath,
        args: [
          "-e",
          `process.stdout.write(Buffer.from('${output}', 'base64'))`,
        ],
      });
    });
  onTestFinished(async () => {
    await app.close();
    spy.mockRestore();
    await rm(dataDirectory, { recursive: true, force: true });
  });
  const bank = await app.execute("banks.create", {
    name: "Limits",
    questions: [{ id: "q", text: "Count?", expected: 42 }],
  });
  return {
    app,
    dataDirectory,
    baseline: {
      bankRevisionId: bank.id,
      agent,
      limits: { maxOutputBytes: 1024 },
    },
  };
}

it.each([
  { damage: "invalid UTF-8", tail: Buffer.from([255, 10]) },
  { damage: "broken JSON", tail: Buffer.from('{"type":"step_finish"') },
  { damage: "non-object", tail: Buffer.from("null") },
])(
  "stops capped research after an OpenCode charge followed by $damage",
  async ({ tail }) => {
    const { app, baseline } = await setup([finish("first")], tail);
    const { session } = await app.execute<"research.launch">(
      "research.launch",
      {
        baseline: { ...baseline, repetitions: 2 },
        researcher: fixtureAgent,
        objective: "Improve",
        maxCostUsd: 0.15,
      },
    );
    await app.waitForIdle();
    const view = await app.execute("runs.get", {
      runId: session.baselineRunId,
    });
    expect(view.attempts).toHaveLength(1);
    expect(view.performance?.target.costUsd).toBeNull();
    expect(view.events.filter((event) => event.type === "usage")).toHaveLength(
      1,
    );
  },
);

it("stops spending when the output limit cuts off a later OpenCode step", async () => {
  const { app, baseline } = await setup([
    finish("first"),
    { ...finish("second"), padding: "x".repeat(1024) },
  ]);
  const { session } = await app.execute<"research.launch">("research.launch", {
    baseline: { ...baseline, repetitions: 2 },
    researcher: fixtureAgent,
    objective: "Improve",
    maxCostUsd: 0.15,
  });
  await app.waitForIdle();
  const view = await app.execute("runs.get", { runId: session.baselineRunId });
  expect(view.attempts).toHaveLength(1);
  expect(view.attempts[0]?.failure?.code).toBe("output_limit");
  expect(view.attempts[0]?.failure?.classification?.usage).toBeUndefined();
  expect(view.events.filter((event) => event.type === "usage")).toHaveLength(1);
});

it("retains the step charge emitted alongside a truncated OpenCode tool result", async () => {
  const { app, baseline } = await setup([
    { type: "step_start", part: { messageID: "one" } },
    {
      type: "tool_use",
      part: {
        type: "tool",
        tool: "fixture_lookup",
        state: {
          status: "completed",
          output: "partial",
          metadata: { metadata: { truncated: true } },
        },
      },
    },
    finish("one"),
  ]);
  const { run } = await app.execute<"runs.launch">("runs.launch", baseline);
  await app.waitForIdle();
  const view = await app.execute("runs.get", { runId: run.id });
  const detail = await app.execute("runs.attempt", {
    runId: run.id,
    attemptId: view.attempts[0]!.id,
  });
  expect(detail.attempt.status).toBe("failed");
  expect(detail.assessments).toHaveLength(0);
  expect(detail.attempt.failure).toMatchObject({
    code: "output_limit",
    classification: {
      usage: { inputTokens: 26, outputTokens: 3, costUsd: 0.1 },
    },
  });
  expect(view.events.filter((event) => event.type === "usage")).toHaveLength(1);
});

const resource = (id: string, truncated = false) => ({
  type: "tool_use",
  part: {
    id,
    type: "tool",
    tool: "opencode_read_mcp_resource",
    state: { status: "completed", metadata: { metadata: { truncated } } },
  },
});

async function limitedResearch(
  packets: object[],
  tail = Buffer.alloc(0),
  budget: { maxCostUsd?: number; maxTotalTokens?: number } = {
    maxCostUsd: 0.15,
  },
) {
  const { app, baseline } = await setup(packets, tail);
  const { session } = await app.execute<"research.launch">("research.launch", {
    baseline: {
      ...baseline,
      agent: { ...agent, settings: { maxTurns: 1 } },
      repetitions: 2,
    },
    researcher: fixtureAgent,
    objective: "Improve",
    ...budget,
  });
  await app.waitForIdle();
  const view = await app.execute("runs.get", { runId: session.baselineRunId });
  const detail = await app.execute("runs.attempt", {
    runId: view.run.id,
    attemptId: view.attempts[0]!.id,
  });
  expect(detail.attempt.status).toBe("failed");
  expect(detail.attempt.error).toMatch(/tool call limit/i);
  expect(detail.attempt.failure?.code).toBe("target_failure");
  expect(detail.assessments).toHaveLength(0);
  return { view, usage: detail.attempt.failure?.classification?.usage };
}

it.each([
  { damage: "an invalid byte", byte: 0xff, budget: { maxCostUsd: 0.15 } },
  { damage: "a partial character", byte: 0xc3, budget: { maxTotalTokens: 40 } },
])(
  "stops capped research when a tool limit leaves a final OpenCode packet with $damage",
  async ({ byte, budget }) => {
    const tail = Buffer.concat([
      Buffer.from('{"type":"step_finish","part":{"id":"'),
      Buffer.from([byte]),
    ]);
    const { view, usage } = await limitedResearch(
      [finish("first"), resource("a"), resource("b")],
      tail,
      budget,
    );
    expect(view.attempts).toHaveLength(1);
    expect(usage).toBeUndefined();
    expect(view.events.filter((event) => event.type === "usage")).toHaveLength(
      1,
    );
  },
);

it("keeps the complete final step without a newline after a tool limit", async () => {
  const { view, usage } = await limitedResearch(
    [resource("a"), resource("b")],
    Buffer.from(JSON.stringify(finish("last"))),
  );
  expect(usage).toMatchObject({
    inputTokens: 26,
    outputTokens: 3,
    costUsd: 0.1,
  });
  expect(view.attempts).toHaveLength(2);
});

it.each([true, false])(
  "stops research after a tool limit followed by another charged step (clipped %s)",
  async (clipped) => {
    const { view, usage } = await limitedResearch([
      finish("first"),
      resource("a"),
      resource("b"),
      { type: "step_start", part: { messageID: "second" } },
      { ...finish("second"), padding: clipped ? "x".repeat(1024) : "" },
    ]);
    expect(view.attempts).toHaveLength(1);
    if (clipped) expect(usage).toBeUndefined();
    else
      expect(usage).toMatchObject({
        inputTokens: 52,
        outputTokens: 6,
        costUsd: 0.2,
      });
  },
);
it("keeps a complete charge and admits the next question when the excess tool also reported truncation", async () => {
  const { view, usage } = await limitedResearch([
    { type: "step_start", part: { messageID: "one" } },
    resource("a"),
    resource("b", true),
    finish("one"),
  ]);
  expect(usage).toMatchObject({
    inputTokens: 26,
    outputTokens: 3,
    costUsd: 0.1,
  });
  expect(view.attempts).toHaveLength(2);
});

it.each([true, false])(
  "reopens OpenCode usage after process cleanup fails (clipped %s)",
  async (clipped) => {
    const { app, baseline, dataDirectory } = await setup([
      finish("first"),
      { ...finish("second"), padding: clipped ? "x".repeat(1024) : "" },
    ]);
    const driver =
      process.platform === "win32"
        ? WindowsProcessDriver.prototype
        : PosixProcessDriver.prototype;
    const cleanup = driver.cleanup;
    const spy = vi
      .spyOn(driver, "cleanup")
      .mockImplementationOnce(async function (this: typeof driver, id) {
        await cleanup.call(this, id);
        throw new Error("Synthetic cleanup failure after exit");
      });
    onTestFinished(() => {
      spy.mockRestore();
    });
    const { run } = await app.execute<"runs.launch">("runs.launch", baseline);
    await app.waitForIdle();
    const runId = run.id;
    const initial = await app.execute("runs.get", { runId });
    await app.close();
    const reopened = await createApplication({
      dataDirectory,
      runtime: fixtureRuntime(),
    });
    try {
      const saved = await reopened.execute("runs.get", { runId });
      expect(saved.attempts[0]).toMatchObject({
        status: "failed",
        failure: { code: "cleanup_failed" },
      });
      expect(saved.events.filter((e) => e.type === "usage")).toHaveLength(
        clipped ? 1 : 2,
      );
      expect(saved.performance?.target).toEqual(initial.performance?.target);
      const coverage = clipped
        ? { reported: 0, missing: 1 }
        : { reported: 1, missing: 0 };
      expect(saved.performance?.target).toMatchObject({
        inputTokens: clipped ? null : 52,
        outputTokens: clipped ? null : 6,
        costUsd: clipped ? null : 0.2,
        reporting: {
          inputTokens: coverage,
          outputTokens: coverage,
          costUsd: coverage,
        },
      });
    } finally {
      await reopened.close();
    }
  },
);

it.each([
  { excess: false, truncated: true, finished: false },
  { excess: true, truncated: false, finished: true },
  { excess: true, truncated: true, finished: false },
])(
  "preserves the response at the OpenCode tool failure after reopening (excess $excess, truncated $truncated)",
  async ({ excess, truncated, finished }) => {
    const response = "Checking the table.";
    const { app, baseline, dataDirectory } = await setup([
      { type: "text", part: { messageID: "old", text: "Earlier message." } },
      { type: "step_start", part: { messageID: "first" } },
      { type: "text", part: { messageID: "first", text: response } },
      ...(excess ? [resource("a")] : []),
      resource("b", truncated),
      finish("first"),
      { type: "step_start", part: { messageID: "later" } },
      { type: "text", part: { messageID: "later", text: "Later message." } },
      ...(finished ? [finish("later")] : []),
    ]);
    const { run } = await app.execute<"runs.launch">("runs.launch", {
      ...baseline,
      agent: { ...agent, settings: { maxTurns: 1 } },
      limits: { maxOutputBytes: 4096 },
    });
    await app.waitForIdle();
    await app.close();
    const reopened = await createApplication({
      dataDirectory,
      runtime: fixtureRuntime(),
    });
    try {
      const runId = run.id;
      const view = await reopened.execute("runs.get", { runId });
      const { attempt, assessments } = await reopened.execute("runs.attempt", {
        runId,
        attemptId: view.attempts[0]!.id,
      });
      expect(assessments).toHaveLength(0);
      expect(attempt.failure?.code).toBe(
        excess ? "target_failure" : "output_limit",
      );
      expect(view.events.filter((e) => e.type === "usage")).toHaveLength(
        finished ? 2 : 1,
      );
      if (finished)
        expect(attempt.failure?.classification?.usage).toMatchObject({
          inputTokens: 52,
          outputTokens: 6,
          costUsd: 0.2,
        });
      else expect(attempt.failure?.classification?.usage).toBeUndefined();
      expect(attempt.failure?.transport).toHaveProperty("text", response);
    } finally {
      await reopened.close();
    }
  },
);
