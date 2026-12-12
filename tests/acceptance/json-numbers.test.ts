import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createApplication } from "../../src/application/application.js";
import { runCli } from "../../src/cli.js";
import { duplicateJsonMembers } from "../../src/contracts/json-members.js";
import { startServer } from "../../src/server.js";
import { parseExpectedAnswer, parseQuestions } from "../../src/web/drafts.js";
import { fixtureRuntime } from "../fixtures/application.js";

function bank(value: string) {
  return `{"name":"IDs","questions":[{"id":"q","text":"Which ID?","expected":[${value}]}]}`;
}

it.each(["9007199254740993", "1.0000000000000001", "1e-400", "1e400"])(
  "rejects an inexact %s in the editor and imported references",
  (token) => {
    expect(() => parseExpectedAnswer(token)).toThrow(/precision|finite/);
    expect(() => parseQuestions(bank(token))).toThrow(
      /JSON question 1.*expected.*(precision|finite)/,
    );
    expect(() =>
      parseQuestions(`question,expected\nFirst?,1\nSecond?,${token}`),
    ).toThrow(/CSV row 3.*expected.*(precision|finite)/);
    expect(parseExpectedAnswer(JSON.stringify(token))).toBe(token);
  },
);

it.each(['{"id":1,"id":2}', '{"id":9007199254740993,"\\u0069d":2}'])(
  "rejects duplicate names in imported and edited answers",
  (value) => {
    expect(() => parseExpectedAnswer(value)).toThrow(/Duplicate JSON member/);
    expect(() => parseQuestions(bank(value))).toThrow(/Duplicate JSON member/);
    expect(parseExpectedAnswer(JSON.stringify(value))).toBe(value);
  },
);

it.each([
  ['"expected":1,"expected":2', "expected answer"],
  ['"text":"B","text":"C"', "text"],
  ['"expected":[0,{"x":1,"\\u0078":2}]', "expected answer.1.x"],
])(
  "locates duplicate fields in question arrays and exports: %s",
  (fields, path) => {
    const questions = `[{"id":"a","text":"A","expected":[1,2,"[,],"]},{"id":"b",${fields}}]`;
    for (const source of [questions, `{"questions":${questions}}`])
      expect(() => parseQuestions(source)).toThrow(
        `JSON question 2, ${path} - Duplicate JSON member name.`,
      );
  },
);

it("keeps array indices out of provider conflict paths", () => {
  const line =
    '{"message":[{"usage":{"count":1,"count":2}}],"type":1,"type":2}';
  expect([...duplicateJsonMembers(line)]).toEqual([
    ["message", "usage", "count"],
    ["type"],
  ]);
});

it("locates precision loss in a nested answer without disclosing its value", () => {
  const input =
    '[{"id":"a","text":"A","expected":1},{"id":"b","text":"B","expected":{"rows":[{"id":9007199254740993}]}}]';
  expect(() => parseQuestions(input)).toThrow(
    /^(?!.*9007199254740993)JSON question 2.*expected.*precision/,
  );
});

it("preserves plain text and equivalent numeric spellings", () => {
  expect(parseExpectedAnswer("Invoice 9007199254740993")).toBe(
    "Invoice 9007199254740993",
  );
  expect(parseExpectedAnswer("[1.0, 1.20e+1, 1e-7, 0.10]")).toEqual([
    1, 12, 1e-7, 0.1,
  ]);
});

it("rejects lossy commands before dispatch and preserves quoted IDs", async () => {
  const dataDirectory = await mkdtemp(join(tmpdir(), "aeh-numbers-"));
  const application = await createApplication({
    dataDirectory,
    runtime: fixtureRuntime(),
  });
  const server = await startServer({ application, dataDirectory, port: 0 });
  try {
    const cli = (value: string) =>
      runCli(["banks.create", "--url", server.url, "--json", bank(value)]);
    for (const value of [
      "9007199254740993",
      "1.0000000000000001",
      "1e-400",
      "1e400",
      '{"id":9007199254740993,"\\u0069d":2}',
    ]) {
      const reason = value.startsWith("{")
        ? /Duplicate JSON member/
        : /precision|finite/;
      await expect(cli(value)).rejects.toThrow(reason);
      const response = await fetch(server.url + "/api/commands/banks.create", {
        method: "POST",
        body: bank(value),
      });
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({
        error: {
          code: "invalid_input",
          message: expect.stringMatching(reason),
        },
      });
    }
    expect((await application.execute("workspace.get", {})).banks).toHaveLength(
      0,
    );
    expect(await cli('"9007199254740993"')).toMatchObject({
      questions: [{ expected: ["9007199254740993"] }],
    });
  } finally {
    await server.close();
    await rm(dataDirectory, { recursive: true, force: true });
  }
});
