import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { helperCommand } from "./harness.js";

function submission(id: number, value: string) {
  return `{"jsonrpc":"2.0","id":${id},"method":"tools/call","params":{"name":"submit_answer","arguments":{"answer":${value}}}}\n`;
}

async function answerHost(stringOnly = false) {
  const directory = await mkdtemp(join(tmpdir(), "aeh-answer-wire-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, "answer.json");
  const format = join(directory, "format.json");
  if (stringOnly)
    await writeFile(
      format,
      JSON.stringify({ type: "scalar", valueType: "string", nullable: false }),
    );
  const { command, args } = helperCommand(
    "answer",
    file,
    ...(stringOnly ? [format] : []),
  );
  function run(input: string | Buffer, shortWrite = false) {
    const result = spawnSync(
      shortWrite ? "bash" : command,
      shortWrite
        ? ["-c", 'trap "" XFSZ; ulimit -f 1; exec "$@"', "-", command, ...args]
        : args,
      {
        cwd: directory,
        env: {
          ...process.env,
          TSX_DISABLE_CACHE: "1",
          AEH_TOOL_BUDGET: JSON.stringify({ directory, maxTurns: 4 }),
        },
        input,
        timeout: 15_000,
      },
    );
    expect(result.status, String(result.stderr)).toBe(0);
    return result.stdout
      .toString()
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
  }
  return { directory, file, run };
}

it("rejects lossy numeric tokens, preserves exact spellings and receipts at the call limit", async () => {
  const { file, run } = await answerHost();
  const replies = run(
    [
      "1.00000000000000001",
      "1e-400",
      '[{"n":9007199254740993}]',
      '["9007199254740993",1.00e1]',
      "1e-400",
    ]
      .map((v, i) => submission(i, v))
      .join(""),
  );
  expect(replies.map((r) => r.id)).toEqual([0, 1, 2, 3, 4]);
  for (const r of replies.slice(0, 3))
    expect(r.result.content[0].text).toMatch(
      /precision.*string.*No answer was recorded/i,
    );
  expect(replies[3].result.content[0].text).toMatch(/Answer recorded/);
  expect(replies[4].result.content[0].text).toMatch(/already recorded/);
  expect(JSON.parse(await readFile(file, "utf8")).answer).toEqual([
    "9007199254740993",
    10,
  ]);
}, 20_000);

it("rejects broken UTF-8 before writing and accepts a real replacement character", async () => {
  const { file, run } = await answerHost();
  const bytes = Buffer.from(submission(1, '"a!b"') + submission(2, '"☃�"'));
  bytes[bytes.indexOf("!")] = 255;
  const replies = run(bytes);
  expect(replies[0].error.message).toMatch(/UTF-8/);
  expect(replies[1].result.content[0].text).toMatch(/Answer recorded/);
  expect(JSON.parse(await readFile(file, "utf8")).answer).toBe("☃�");
}, 20_000);

it.runIf(process.platform === "linux")(
  "allows correction after a real short disk write and removes staging files",
  async () => {
    const { file, directory, run } = await answerHost();
    const replies = run(
      submission(1, JSON.stringify("x".repeat(2000))) +
        submission(2, '"retry"'),
      true,
    );
    expect(replies[0].result.isError).toBe(true);
    expect(replies[1].result.content[0].text).toMatch(/Answer recorded/);
    expect(JSON.parse(await readFile(file, "utf8")).answer).toBe("retry");
    expect((await readdir(directory)).sort()).toEqual([
      "0",
      "1",
      "answer.json",
    ]);
  },
  20_000,
);

it("allows correction of duplicate answer fields before sealing", async () => {
  const { file, run } = await answerHost();
  const repeated = '{"amount":41,"\\u0061mount":42}';
  const replies = run(
    submission(1, repeated) +
      submission(2, '41,"answer":42') +
      submission(3, '{"amount":43}') +
      submission(4, repeated),
  );
  for (const { result } of replies.slice(0, 2)) {
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(
      /duplicate.*No answer was recorded/i,
    );
  }
  expect(replies[2].result.content[0].text).toMatch(/Answer recorded/);
  expect(replies[3].result.content[0].text).toMatch(/already recorded/);
  expect(JSON.parse(await readFile(file, "utf8")).answer).toEqual({
    amount: 43,
  });
}, 20_000);

function nested(depth: number) {
  return "[".repeat(depth) + "1" + "]".repeat(depth);
}

it("rejects answers too deep for an attempt before issuing a receipt", async () => {
  const { file, run } = await answerHost();
  const replies = run(
    submission(1, nested(1001)) +
      submission(2, nested(999)) +
      submission(3, nested(998)),
  );
  for (const { result } of replies.slice(0, 2))
    expect(result.content[0].text).toMatch(/deep.*No answer was recorded/i);
  expect(replies[2].result.content[0].text).toMatch(/Answer recorded/);
  expect(await readFile(file, "utf8")).toBe('{"answer":' + nested(998) + "}");
  expect(
    JSON.parse(await readFile(file + ".rejection.json", "utf8")),
  ).not.toHaveProperty("answer");
}, 20000);

it("keeps format rejection details within the failed attempt nesting limit", async () => {
  const { file, run } = await answerHost(true);
  const replies = run(submission(1, nested(997)) + submission(2, '"valid"'));
  expect(replies[0].result.isError).toBe(true);
  expect(replies[1].result.content[0].text).toMatch(/Answer recorded/);
  const rejection = JSON.parse(
    await readFile(file + ".rejection.json", "utf8"),
  );
  expect(rejection.error).toMatch(/string/);
  expect(Object.hasOwn(rejection, "answer")).toBe(false);
}, 20000);

it("correlates deeply nested submissions before and after a correction", async () => {
  const { file, run } = await answerHost();
  const replies = run(
    submission(13, nested(4000)) +
      submission(14, "42") +
      submission(15, nested(4000)),
  );
  expect(replies.map((reply) => reply.id)).toEqual([13, 14, 15]);
  expect(replies[0].result.content[0].text).toMatch(
    /deep.*No answer was recorded/i,
  );
  expect(replies[1].result.content[0].text).toMatch(/Answer recorded/);
  expect(replies[2].result.content[0].text).toMatch(/already recorded/);
  expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ answer: 42 });
}, 20000);
