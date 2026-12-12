import { fixtureRuntime } from "../../tests/fixtures/application.js";
import { resolveJudge } from "../application/llm-judge.js";
import { afterEach, expect, it, vi } from "vitest";
import { judgeSchema } from "../contracts.js";
import { judgeSystemPrompt } from "./drafts.js";
import { submitAssessment } from "./assessment-submission.js";

afterEach(() => vi.unstubAllGlobals());

it("mirrors only the prompts that followed the original rubric", () => {
  expect(judgeSystemPrompt(undefined, "New")).toBe("New");
  expect(judgeSystemPrompt(judgeSchema.parse({}), "New")).toBe("New");
  const saved = (systemPrompt: string) =>
    judgeSchema.parse({
      enabled: true,
      instructions: "Old",
      agent: { model: "m", harness: "codex", systemPrompt },
    });
  const inherited = judgeSchema.parse({
    enabled: true,
    instructions: "Old",
    agent: { model: "m", harness: "codex" },
  });
  expect(judgeSystemPrompt(inherited, "Old")).toBe(
    inherited.agent!.systemPrompt,
  );
  expect(judgeSystemPrompt(inherited, "New")).toBe(
    inherited.agent!.systemPrompt,
  );
  expect(judgeSystemPrompt(saved("Old"), "New")).toBe("New");
  expect(judgeSystemPrompt(saved("Independent"), "New")).toBe("Independent");
});

it("keeps only unanswered assessment receipts and allows another deliberate pass", async () => {
  const store = new Map<string, string>();
  vi.stubGlobal("sessionStorage", {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => store.set(k, v),
    removeItem: (k: string) => store.delete(k),
  });
  const keys: string[] = [];
  vi.stubGlobal("fetch", async (_url: string, { body }: { body: string }) => {
    keys.push(JSON.parse(body).idempotencyKey);
    if (keys.length === 1) throw new Error("disconnected");
    return Response.json({ id: "pass" });
  });
  const create = (name: string) =>
    submitAssessment("workspace", "runs.assess", {
      runId: "r",
      name,
      source: "deterministic",
    });
  await expect(create("private rubric")).rejects.toThrow(/confirm/i);
  expect([...store.values()].join("")).not.toContain("private rubric");
  await create("another");
  await create("private rubric");
  await create("private rubric");
  expect(keys[0]).toBeTruthy();
  expect(keys[2]).toBe(keys[0]);
  expect(new Set(keys).size).toBe(3);
  expect(store.size).toBe(0);
});

it("recovers an edited historical judge request without merging later edits or deliberate new assessments", async () => {
  const store = new Map<string, string>();
  vi.stubGlobal("sessionStorage", {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => store.set(k, v),
    removeItem: (k: string) => store.delete(k),
  });
  const bodies: string[] = [];
  vi.stubGlobal("fetch", async (_url: string, { body }: { body: string }) => {
    bodies.push(body);
    if (bodies.length === 1) throw new Error("lost response");
    return Response.json({ id: "saved" });
  });
  const original = judgeSchema.parse({
    enabled: true,
    instructions: "Earlier",
    agent: { harness: "codex", model: "judge" },
  });
  const send = (
    instructions: string,
    prompt = judgeSystemPrompt(original, instructions),
  ) =>
    submitAssessment("workspace", "runs.assess", {
      runId: "run",
      source: "llm",
      name: "Score",
      judge: {
        ...original,
        instructions,
        agent: { ...original.agent!, systemPrompt: prompt },
      },
    });
  await expect(send("Edited", original.agent!.systemPrompt)).rejects.toThrow(
    /confirm/i,
  );
  await send("Different");
  await send("Edited");
  await send("Edited");
  expect(bodies[2]).toBe(bodies[0]);
  expect(
    new Set(bodies.map((body) => JSON.parse(body).idempotencyKey)).size,
  ).toBe(3);
  const judge = judgeSchema.parse(JSON.parse(bodies[3]!).judge);
  expect(judge.agent?.systemPrompt).toBe(original.agent!.systemPrompt);
  expect(
    (await resolveJudge(fixtureRuntime(), judge)).agent?.systemPrompt,
  ).toBe("Edited");
});
