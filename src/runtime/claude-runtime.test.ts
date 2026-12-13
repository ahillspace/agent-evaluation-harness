import { ConnectionService } from "./connections.js";
import { supportedVersion } from "../../tests/fixtures/harness-version.js";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { createRuntime } from "./index.js";
import { ProcessSupervisor } from "./process-supervisor.js";
import { immutableAnswerReceipt } from "./mcp-receipts.js";

const assistant = (id: string, text: string) => ({
  type: "assistant",
  message: { id, content: [{ type: "text", text }] },
});
const result = (is_error = false) => ({
  type: "result",
  is_error,
  subtype: is_error ? "error_max_turns" : "success",
  usage: { input_tokens: 10, output_tokens: 15 },
});
const toolResult = (is_error = false) => ({
  type: "user",
  message: {
    content: [{ type: "tool_result", tool_use_id: "fixture-call", is_error }],
  },
});

async function execute(
  mode:
    | "answer"
    | "extra"
    | "rejection"
    | "format"
    | "split"
    | { events: unknown[]; answer?: number; exitCode?: number },
  maxTurns = 1,
) {
  const directory = await mkdtemp(join(tmpdir(), "aeh-claude-runtime-"));
  const runtime = createRuntime({ stateDirectory: directory });
  const run = vi
    .spyOn(ProcessSupervisor.prototype, "run")
    .mockImplementation(async (spec) => {
      if (spec.args[0] === "--version") return supportedVersion;
      const send = (event: unknown) =>
        spec.onLine?.(
          typeof event === "string" ? event : JSON.stringify(event),
          () => {},
        );
      let exitCode = 0;
      if (typeof mode === "object") {
        if (mode.answer !== undefined)
          await writeFile(
            join(spec.cwd, "answer.json"),
            JSON.stringify({ answer: mode.answer }),
          );
        for (const event of mode.events) send(event);
        exitCode = mode.exitCode ?? 1;
      } else if (mode === "answer" || mode === "extra") {
        await writeFile(
          join(spec.cwd, "answer.json"),
          JSON.stringify({ answer: 42 }),
        );
        send(toolResult());
        if (Number(spec.args[spec.args.indexOf("--max-turns") + 1]) === 1) {
          send(result(true));
          exitCode = 1;
        } else {
          if (mode === "extra") send(toolResult());
          send(assistant("final", "Done"));
          send(result());
        }
      } else if (mode === "split") {
        send(assistant("before", "Earlier response"));
        send(assistant("final", '{"verdict":'));
        send(assistant("final", "true}"));
        send(result());
      } else {
        if (mode === "format")
          await writeFile(
            join(spec.cwd, "answer.json.rejection.json"),
            '{"message":"invalid answer"}',
          );
        send(toolResult(true));
        send(result());
      }
      return {
        exitCode,
        stdout: "",
        stderr: "",
        interrupted: false,
        timedOut: false,
        outputLimited: false,
        durationMs: 1,
      };
    });
  try {
    const agent = {
      harness: "claude",
      model: "fixture",
      systemPrompt: "Test",
      settings: { maxTurns },
      tools: [],
      connections: [],
    };
    const common = {
      question: { id: "q", text: "Test", tags: [] },
      artifactDirectory: directory,
      timeoutMs: 5000,
      signal: new AbortController().signal,
    };
    if (mode === "split")
      return await runtime.judge({
        ...common,
        configuration: { enabled: true, agent, instructions: "Test" },
        expected: 42,
        answer: 42,
      });
    return await runtime.execute({
      ...common,
      target: { kind: "managed", agent },
      runId: "run",
      attemptId: "attempt",
      repetition: 1,
      maxOutputBytes: 100000,
      onEvent() {},
      async checkpoint() {},
    });
  } finally {
    run.mockRestore();
    await runtime.close();
    await rm(directory, { recursive: true, force: true });
  }
}

it("leaves room to finish a recorded answer without allowing an extra tool", async () => {
  await expect(execute("answer")).resolves.toMatchObject({
    answer: 42,
    text: "Done",
  });
  await expect(execute("extra")).rejects.toMatchObject({
    code: "target_failure",
  });
});

it.each([
  [401, "authentication", false],
  [403, "authentication", false],
  [429, "rate-limit", true],
] as const)(
  "preserves terminal Claude API status %i for admission",
  async (statusCode, category, transient) => {
    await expect(
      execute({
        events: [
          { type: "system", subtype: "api_retry", error_status: 503 },
          {
            ...result(),
            is_error: true,
            terminal_reason: "api_error",
            api_error_status: statusCode,
            result: "Request rejected.",
          },
        ],
      }),
    ).rejects.toMatchObject({
      executionFailure: { category, transient, retrySafety: "no-side-effects" },
      evidence: { statusCode },
    });
  },
);

it("accepts a turn limit only after a confirmed submission and a matched answer receipt", async () => {
  const call = (id: string, name = "mcp__answer__submit_answer") => ({
    type: "assistant",
    message: { id: "msg" + id, content: [{ type: "tool_use", id, name }] },
  });
  const reply = (id: string, text: string, is_error: boolean) => ({
    type: "user",
    message: {
      content: [
        {
          type: "tool_result",
          tool_use_id: id,
          content: [{ type: "text", text }],
          is_error,
        },
      ],
    },
  });
  const first = [call("a"), reply("a", "Answer recorded.", false)];
  const receipt = reply("b", immutableAnswerReceipt, true);
  const limit = {
    ...result(true),
    terminal_reason: "max_turns",
    stop_reason: "tool_use",
  };
  const events = [...first, call("b"), receipt, limit];
  await expect(execute({ events, answer: 42 })).resolves.toMatchObject({
    answer: 42,
    usage: { inputTokens: 10, outputTokens: 15 },
  });
  const repeats = {
    type: "assistant",
    message: {
      id: "repeats",
      content: [...call("b").message.content, ...call("c").message.content],
    },
  };
  const other = reply("c", immutableAnswerReceipt, true);
  const group = (...replies: (typeof receipt)[]) => ({
    type: "user",
    message: { content: replies.flatMap((item) => item.message.content) },
  });
  for (const responses of [
    [receipt, other],
    [group(receipt, other)],
    [group(other, receipt)],
  ]) {
    await expect(
      execute({ events: [...first, repeats, ...responses, limit], answer: 42 }),
    ).resolves.toMatchObject({ answer: 42 });
  }
  // Spare tool capacity must not make mixed replies eligible for the native limit exception.
  const text = { type: "text", text: "Extra" };
  const user = (...content: unknown[]) => ({
    type: "user",
    message: { content },
  });
  const [b, c] = group(receipt, other).message.content;
  for (const responses of [
    [user(text, b, c)],
    [user(b, text, c)],
    [user(b, c, text)],
    [receipt, user(c, text)],
    [receipt, other, user(text)],
    [receipt, other, user()],
    [group(receipt, reply("c", "Rejected", true))],
  ]) {
    await expect(
      execute(
        { events: [...first, repeats, ...responses, limit], answer: 42 },
        2,
      ),
    ).rejects.toMatchObject({ code: "target_failure" });
  }
  const terminal = JSON.stringify(limit);
  const repeated = JSON.stringify(call("b")).replace(
    '"content":',
    '"usage":{"input_tokens":500,"input_\\u0074okens":10},"content":',
  );
  const withUsage = await execute({
    events: [...first, repeated, receipt, limit],
    answer: 42,
  });
  expect(withUsage).toMatchObject({ answer: 42 });
  expect(withUsage.usage).toBeUndefined();
  expect(withUsage).toHaveProperty("transcript.2", repeated);
  const ambiguous = terminal.replace(
    '"input_tokens":10',
    '"input_tokens":500,"input_\\u0074okens":10',
  );
  for (const packet of [
    ambiguous,
    terminal.replace(
      '"usage":',
      '"modelUsage":{"model":{"inputTokens":500,"inputTokens":10}},"usage":',
    ),
    terminal.replace('"usage":', '"usage":{"input_tokens":500},"usage":'),
    terminal.replace(
      '"usage":',
      '"total_cost_usd":5,"total_cost_usd":1,"usage":',
    ),
  ]) {
    const output = await execute({
      events: [...first, call("b"), receipt, packet],
      answer: 42,
    });
    expect(output).toMatchObject({ answer: 42 });
    expect(output.usage).toBeUndefined();
    expect(output).toHaveProperty("transcript.4", packet);
  }
  for (const invalid of [
    [...first, repeats, receipt, limit],
    [
      ...first,
      call("b"),
      {
        type: "user",
        message: {
          content: [
            ...receipt.message.content,
            { type: "text", text: "Extra" },
          ],
        },
      },
      limit,
    ],
    [...first, repeats, group(receipt, receipt), limit],
    [...first, repeats, group(receipt, reply("c", "Rejected", true)), limit],
    [
      ...first,
      repeats,
      group(receipt, reply("other", immutableAnswerReceipt, true)),
      limit,
    ],
    [
      ...first,
      repeated.replace('"id":"b"', '"id":"other","id":"b"'),
      receipt,
      limit,
    ],
    [...first, repeated, reply("other", immutableAnswerReceipt, true), limit],
    [
      ...first,
      repeated,
      receipt,
      terminal.replace(
        '"terminal_reason":',
        '"terminal_reason":"api_error","terminal_reason":',
      ),
    ],
    [...first, call("b"), receipt, ambiguous, ambiguous],
    [
      ...first,
      call("b"),
      receipt,
      ambiguous.replace(
        '"terminal_reason":',
        '"terminal_reason":"api_error","terminal_reason":',
      ),
    ],
    [
      ...first,
      call("b"),
      receipt,
      ambiguous.replace('"stop_reason":"tool_use"', '"other":"tool_use"'),
    ],
    [
      ...first,
      call("b"),
      JSON.stringify(receipt).replace(
        '"tool_use_id":',
        '"tool_use_id":"other","tool_use_id":',
      ),
      limit,
    ],
    [...first, call("b"), ambiguous],
    [call("b"), receipt, limit],
    [call("a"), call("b"), first[1], receipt, limit],
    [...first, call("a"), reply("a", immutableAnswerReceipt, true), limit],
    [...first, call("c"), receipt, limit],
    [...first, call("c", "mcp__tableau__query"), call("b"), receipt, limit],
    [...first, call("b", "mcp__tableau__query"), receipt, limit],
    [...first, call("b"), limit],
    [
      ...first,
      call("b"),
      receipt,
      { ...limit, subtype: "error_during_execution" },
    ],
    [...first, call("b"), receipt, { ...limit, api_error_status: 403 }],
    [...first, call("b"), receipt, limit, assistant("late", "extra")],
  ])
    await expect(
      execute({ events: invalid, answer: 42 }),
    ).rejects.toMatchObject({
      code: "target_failure",
    });
  await expect(execute({ events })).rejects.toMatchObject({
    code: "tool_rejected",
  });
});

it("preserves nested Claude tool errors and prioritizes a rejected submission", async () => {
  await expect(execute("rejection")).rejects.toMatchObject({
    code: "tool_rejected",
    evidence: { toolRejectionObserved: true },
  });
  await expect(execute("format")).rejects.toMatchObject({
    code: "submission_rejected",
    evidence: { toolRejectionObserved: true },
  });
});
it("reassembles a split verdict from only the last Claude assistant message", async () => {
  await expect(execute("split")).resolves.toMatchObject({
    verdict: true,
    usage: { inputTokens: 10, outputTokens: 15 },
  });
});

it.each([false, true])(
  "withholds ambiguous Claude usage on a result with is_error=%s",
  async (failed) => {
    const packet = JSON.stringify(result(failed)).replace(
      '"input_tokens":10',
      '"input_tokens":500,"input_\\u0074okens":10',
    );
    const call = execute({
      events: [packet],
      answer: 42,
      exitCode: failed ? 1 : 0,
    });
    if (failed) {
      await expect(call).rejects.not.toHaveProperty("executionFailure.usage");
      await expect(call).rejects.toMatchObject({
        evidence: { transcript: [packet] },
      });
    } else {
      const output = await call;
      expect(output.usage).toBeUndefined();
      expect(output).toMatchObject({ answer: 42, transcript: [packet] });
    }
  },
);

it("retains conflicting assistant usage even when a later Claude result reports valid totals", async () => {
  const packet = JSON.stringify(assistant("final", "done")).replace(
    '"content":',
    '"usage":{"input_tokens":100,"input_tokens":2},"content":',
  );
  const output = await execute({
    events: [packet, result()],
    answer: 42,
    exitCode: 0,
  });
  expect(output).toMatchObject({ answer: 42, text: "done" });
  expect(output.usage).toBeUndefined();
  expect(output).toHaveProperty("transcript.0", packet);
});

it("redacts escaped values while retaining both assistant usage fields", async () => {
  const materialize = vi
    .spyOn(ConnectionService.prototype, "materialize")
    .mockResolvedValue({ env: {}, mcp: [], secrets: ["synthetic-marker"] });
  try {
    const packet = JSON.stringify(assistant("final", "done")).replace(
      '"content":',
      '"usage":{"input_tokens":123,"input_tokens":4,"label":"synthetic-\\u006darker"},"content":',
    );
    const output = await execute({
      events: [packet, result()],
      answer: 42,
      exitCode: 0,
    });
    expect(output.usage).toBeUndefined();
    expect(output).toHaveProperty(
      "transcript.0",
      packet.replace("synthetic-\\u006darker", "[REDACTED]"),
    );
  } finally {
    materialize.mockRestore();
  }
});
