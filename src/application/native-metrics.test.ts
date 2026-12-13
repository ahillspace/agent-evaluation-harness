import { canonical } from "../domain/identity.js";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { supportedVersion } from "../../tests/fixtures/harness-version.js";
import { createRuntime } from "../runtime/index.js";
import { ProcessSupervisor } from "../runtime/process-supervisor.js";
import {
  fixtureAgent,
  fixtureRuntime,
} from "../../tests/fixtures/application.js";
import { normalizeEvent } from "../runtime/harness.js";
import { summarizeProviderActivity } from "../runtime/provider-activity.js";
import { HarnessUsage, normalizeHarnessUsage } from "../runtime/usage.js";
import { createApplication } from "./application.js";
import type { Json } from "../contracts.js";

const item = (id: string) => ({
  type: "mcp_tool_call",
  server: "answer",
  tool: "submit_answer",
  id,
});
const batch = {
  type: "assistant",
  message: {
    content: ["a", "b"].map((id) => ({ type: "tool_use", name: "Read", id })),
  },
};
const codex = [
  { type: "item.started", item: item("a") },
  { type: "item.completed", item: item("a") },
  { type: "item.completed", item: item("b") },
];
const usage = {
  input_tokens: 20,
  output_tokens: 10,
  cached_input_tokens: 4,
  cache_write_input_tokens: 17,
};

it.each([
  ["claude", "absent"],
  ["claude", "read-only"],
  ["codex", "absent"],
  ["codex", "contradictory"],
])(
  "agrees on distinct %s tool calls with %s cache evidence",
  async (harness, cache) => {
    const dataDirectory = await mkdtemp(join(tmpdir(), "native-metrics-"));
    const transcript: Record<string, Json>[] =
      harness === "claude"
        ? [batch]
        : cache === "contradictory"
          ? [...codex, { type: "turn.completed", usage }]
          : codex;
    const app = await createApplication({
      dataDirectory,
      runtime: fixtureRuntime({
        normalizeRecordedUsage: HarnessUsage.replay,
        summarizeActivity: (name, lines) =>
          summarizeProviderActivity(name, lines, []),
        async execute(input) {
          for (const line of transcript)
            input.onEvent(normalizeEvent(harness, line)!);
          return {
            answer: 42,
            text: "42",
            transcript,
            // Older writers sealed the read count despite conflicting cache writes.
            usage: {
              ...(cache === "read-only" ? {} : { inputTokens: 20 }),
              outputTokens: 10,
              cachedInputTokens: 4,
            },
          };
        },
      }),
    });
    try {
      const bank = await app.execute("banks.create", {
        name: "Test",
        questions: [{ id: "q", text: "?", expected: 42 }],
      });
      const { run } = await app.execute("runs.launch", {
        agent: { ...fixtureAgent, harness },
        bankRevisionId: bank.id,
        repetitions: 2,
      });
      await app.waitForIdle();
      const listed = (await app.execute("runs.list", {})).runs[0]!.performance!
        .target;
      const view = await app.execute("runs.observe", { runId: run.id });
      expect(view.metrics?.tools.harnessCalls).toBe(4);
      expect.soft(listed.toolCalls).toBe(4);
      expect(view.performance?.target).toEqual(listed);
      const cached = cache === "contradictory" ? null : 8;
      expect.soft(listed.cachedInputTokens).toBe(cached);
      expect(view.metrics?.tokens.cacheRead.value).toBe(cached);
      if (cache === "read-only") {
        expect(view.metrics?.tokens.input.value).toBeNull();
        expect(view.metrics?.tokens.modelCalls.value).toBeNull();
      }
      const detail = await app.execute("runs.attempt", {
        runId: run.id,
        attemptId: view.attempts[0]!.id,
      });
      expect(detail.attempt.output?.usage?.cachedInputTokens).toBe(4);
    } finally {
      await app.close();
      await rm(dataDirectory, { recursive: true, force: true });
    }
  },
);

it("retains inclusive Codex tokens but suppresses an inconsistent cache split", () => {
  expect(normalizeHarnessUsage("codex", usage)).toEqual({
    inputTokens: 20,
    outputTokens: 10,
  });
  expect(
    normalizeHarnessUsage("codex", { ...usage, cache_write_input_tokens: 16 }),
  ).toEqual({ inputTokens: 20, outputTokens: 10, cachedInputTokens: 4 });
});

it.each(["codex", "opencode", "claude"] as const)(
  "reopens listings after a deeply nested %s tool event",
  async (harness) => {
    const dataDirectory = await mkdtemp(join(tmpdir(), "native-metrics-"));
    const nested = JSON.parse(
      "[".repeat(1001) + "42" + "]".repeat(1001),
    ) as Json;
    const runtime = fixtureRuntime({
      async execute({ onEvent }) {
        if (harness === "claude")
          onEvent({
            type: "tool.started",
            message: "Start",
            data: { ...batch, nested },
          });
        else {
          if (harness === "codex")
            onEvent({
              type: "tool.started",
              message: "Start",
              data: { id: "a" },
            });
          for (const id of ["a", "b"])
            onEvent({
              type: "tool.completed",
              message: "Done",
              data: { id, callID: id, nested },
            });
        }
        return { answer: 42, text: "42" };
      },
    });
    let app = await createApplication({ dataDirectory, runtime });
    try {
      const bank = await app.execute("banks.create", {
        name: "Test",
        questions: [{ id: "q", text: "?", expected: 42 }],
      });
      const { run } = await app.execute("runs.launch", {
        agent: { ...fixtureAgent, harness },
        bankRevisionId: bank.id,
      });
      await app.waitForIdle();
      await app.close();
      app = await createApplication({ dataDirectory, runtime });
      expect(
        (await app.execute("workspace.get", {})).runs[0]?.performance?.target
          .toolCalls,
      ).toBe(2);
      expect(
        (await app.execute("runs.list", {})).runs[0]?.performance?.target
          .toolCalls,
      ).toBe(2);
      const view = await app.execute("runs.get", { runId: run.id });
      expect(view.performance?.target.toolCalls).toBe(2);
      const { events } = await app.execute("runs.attempt", {
        runId: run.id,
        attemptId: view.attempts[0]!.id,
      });
      expect(
        events.some((e) =>
          JSON.stringify(e.data)?.includes(JSON.stringify(nested)),
        ),
      ).toBe(true);
    } finally {
      await app.close();
      await rm(dataDirectory, { recursive: true, force: true });
    }
  },
);

it.each(["completed", "failed"])(
  "reopens a %s attempt with a deeply nested native transcript",
  async (status) => {
    const dataDirectory = await mkdtemp(join(tmpdir(), "native-transcript-"));
    const nested = JSON.parse(
      "[".repeat(1001) + "42" + "]".repeat(1001),
    ) as Json;
    const transcript = [
      { type: "item.completed", item: { ...item("a"), result: nested } },
    ];
    const runtime = fixtureRuntime({
      summarizeActivity: (name, lines) =>
        summarizeProviderActivity(name, lines, []),
      async execute({ onEvent }) {
        onEvent({
          type: "tool.completed",
          message: "Done",
          data: transcript[0],
        });
        if (status === "failed")
          throw Object.assign(new Error("Failed after tool"), {
            code: "target_failure",
            evidence: { transcript },
          });
        return { answer: 42, text: "42", transcript };
      },
    });
    let app = await createApplication({ dataDirectory, runtime });
    try {
      const bank = await app.execute("banks.create", {
        name: "Test",
        questions: [{ id: "q", text: "?", expected: 42 }],
      });
      const { run } = await app.execute("runs.launch", {
        agent: fixtureAgent,
        bankRevisionId: bank.id,
      });
      await app.waitForIdle();
      const before = await app.execute("runs.get", { runId: run.id });
      expect(before.attempts[0]?.status).toBe(status);
      await app.close();
      app = await createApplication({ dataDirectory, runtime });
      const view = await app.execute("runs.get", { runId: run.id });
      expect(view.metrics?.tools.harnessCalls).toBe(1);
      const detail = await app.execute("runs.attempt", {
        runId: run.id,
        attemptId: view.attempts[0]!.id,
      });
      const { attempt } = detail;
      if (status === "completed") {
        expect(detail.assessments[0]?.assessment.deterministic.status).toBe(
          "correct",
        );
        expect(canonical(attempt.output?.transcript)).toBe(
          canonical(transcript),
        );
      } else
        expect(canonical(attempt.failure?.transport)).toBe(
          canonical({ transcript }),
        );
    } finally {
      await app.close();
      await rm(dataDirectory, { recursive: true, force: true });
    }
  },
);

it("reopens Claude tool calls and errors independently of ambiguous metering", async () => {
  const dataDirectory = await mkdtemp(join(tmpdir(), "claude-activity-"));
  const native = createRuntime({ stateDirectory: dataDirectory });
  const runtime = fixtureRuntime({
    execute: native.execute.bind(native),
    normalizeRecordedUsage: HarnessUsage.replay,
    summarizeActivity: (name, lines) =>
      summarizeProviderActivity(name, lines, ["tableau"]),
  });
  const packet = (type: string, content: Json[]) =>
    JSON.stringify({
      type,
      message: { id: type, content, usage: { input_tokens: 2 } },
    }).replace('"input_tokens":2', '"input_tokens":100,"input_\\u0074okens":2');
  const transcript = [
    packet("assistant", [
      { type: "tool_use", id: "q", name: "mcp__tableau__query" },
      { type: "tool_use", id: "a", name: "mcp__answer__submit_answer" },
    ]),
    packet("user", [
      {
        type: "tool_result",
        tool_use_id: "q",
        is_error: true,
        content: "Unknown Field: Sales.",
      },
    ]),
    {
      type: "result",
      is_error: false,
      usage: { input_tokens: 2, output_tokens: 3 },
    },
  ];
  const runProcess = vi
    .spyOn(ProcessSupervisor.prototype, "run")
    .mockImplementation(async (spec) => {
      if (spec.args[0] === "--version") return supportedVersion;
      await writeFile(join(spec.cwd, "answer.json"), '{"answer":42}');
      for (const line of transcript)
        spec.onLine?.(
          typeof line === "string" ? line : JSON.stringify(line),
          () => {},
        );
      return { ...supportedVersion, stdout: "" };
    });
  let app = await createApplication({ dataDirectory, runtime });
  try {
    const bank = await app.execute("banks.create", {
      name: "Test",
      questions: [{ id: "q", text: "?", expected: 42 }],
    });
    const { run } = await app.execute("runs.launch", {
      agent: { ...fixtureAgent, harness: "claude" },
      bankRevisionId: bank.id,
    });
    await app.waitForIdle();
    await app.close();
    app = await createApplication({ dataDirectory, runtime });
    const view = await app.execute("runs.get", { runId: run.id });
    const { attempt } = await app.execute("runs.attempt", {
      runId: run.id,
      attemptId: view.attempts[0]!.id,
    });
    expect(attempt.output?.transcript).toEqual(transcript);
    expect(attempt.output?.usage).toBeUndefined();
    expect(view.performance?.target.toolCalls).toBe(2);
    const { metrics } = await app.execute("runs.observe", { runId: run.id });
    expect(metrics?.tokens.input.value).toBeNull();
    expect(metrics?.tools).toMatchObject({
      connectionCalls: 1,
      harnessCalls: 1,
      errors: { query: 1 },
      byTool: [
        { name: "query", calls: 1, errors: { query: 1 } },
        { name: "submit_answer", calls: 1 },
      ],
    });
  } finally {
    runProcess.mockRestore();
    await app.close();
    await native.close();
    await rm(dataDirectory, { recursive: true, force: true });
  }
});

it.each<[Record<string, Json>, Record<string, Json>, boolean]>([
  [{ id: "p1", callID: "a" }, { id: "p1", callID: "b" }, true],
  [{ callID: "shared" }, { callID: "shared" }, true],
  [{}, {}, false],
  [{ id: "", callID: "a" }, { id: "", callID: "a" }, false],
  [{ callID: "" }, { callID: "" }, false],
  [{ id: 1, callID: "a" }, { id: 2, callID: "a" }, true],
  [{ id: 1, callID: "a" }, { id: 1, callID: "b" }, false],
  [{ id: 1, callID: 2 }, { id: 1, callID: 2 }, false],
  [{ id: "1" }, { id: "2" }, false],
  [{ id: {}, callID: "a" }, { id: "{}", callID: "a" }, false],
])(
  "reopens OpenCode calls across attempts and messages (%j then %j, repeat %s)",
  async (first, second, repeat) => {
    const dataDirectory = await mkdtemp(join(tmpdir(), "opencode-activity-"));
    const nested = JSON.parse(
      "[".repeat(1001) + "42" + "]".repeat(1001),
    ) as Json;
    const lookup = (ids: Record<string, Json>, messageID = "m1") => ({
      type: "tool_use",
      part: {
        type: "tool",
        messageID,
        ...ids,
        tool: "tableau_lookup",
        state: { status: "completed" },
      },
    });
    const query = (ids: Record<string, Json>) => ({
      type: "tool_use",
      part: {
        type: "tool",
        messageID: "m1",
        ...ids,
        tool: "tableau_query",
        state: { status: "error", error: "Query failed", input: nested },
      },
    });
    const transcript = [
      lookup(first),
      lookup(second),
      query(first),
      query(second),
      { type: "step_finish", part: { id: "step", tool: "a" } },
      { type: "step_finish", part: { id: "step", tool: "b" } },
      lookup(first, "m2"),
    ];
    const open = () =>
      createApplication({
        dataDirectory,
        runtime: fixtureRuntime({
          summarizeActivity: (name, lines) =>
            summarizeProviderActivity(name, lines, ["tableau"]),
          async execute({ onEvent }) {
            for (const line of transcript)
              onEvent(normalizeEvent("opencode", line)!);
            return { answer: 42, text: "42", transcript };
          },
        }),
      });
    let app = await open();
    try {
      const bank = await app.execute("banks.create", {
        name: "Fixture",
        questions: [{ id: "q", text: "?", expected: 42 }],
      });
      const { run } = await app.execute("runs.launch", {
        bankRevisionId: bank.id,
        repetitions: 2,
        agent: { ...fixtureAgent, harness: "opencode" },
      });
      await app.waitForIdle();
      await app.close();
      app = await open();
      const view = await app.execute("runs.observe", { runId: run.id });
      const calls = repeat ? 2 : 4;
      expect
        .soft(view.performance?.target)
        .toMatchObject({ toolCalls: calls * 2 + 2, turns: 2 });
      expect(view.metrics?.tools.byTool).toMatchObject([
        { name: "lookup", calls: calls + 2, errors: { query: 0 } },
        { name: "query", calls, errors: { query: calls } },
      ]);
    } finally {
      await app.close();
      await rm(dataDirectory, { recursive: true, force: true });
    }
  },
);
