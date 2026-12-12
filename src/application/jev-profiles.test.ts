import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { it, expect, onTestFinished } from "vitest";
import { fixtureRuntime } from "../../tests/fixtures/application.js";
import { answerOnlyJevSettings } from "../contracts/answer-only-judge.js";
import { createApplication } from "./application.js";

async function bankFixture() {
  const dataDirectory = await mkdtemp(join(tmpdir(), "aeh-jev-profiles-"));
  onTestFinished(() => rm(dataDirectory, { recursive: true, force: true }));
  const app = await createApplication({
    dataDirectory,
    runtime: fixtureRuntime(),
  });
  onTestFinished(() => app.close());
  const { bankId } = await app.execute("banks.create", {
    name: "Bank",
    questions: [{ id: "old", text: "First?", expected: 42 }],
  });
  return { app, bankId };
}

it("publishes answer-only defaults, preserving authored fields and valid earlier question IDs", async () => {
  const { app, bankId } = await bankFixture();
  const first = await app.execute("jev.profiles.publish", {
    bankId,
    name: "Default",
    settings: {},
  });
  expect(first.settings).toEqual(answerOnlyJevSettings());
  expect(first.settings.instructions).toContain("answer key");
  await app.execute("banks.revise", {
    name: "Bank",
    bankId,
    questions: [{ id: "new", text: "Second?", expected: 1 }],
  });
  const profile = await app.execute("jev.profiles.publish", {
    bankId,
    name: "Edited",
    settings: {
      instructions: "Keep this",
      checks: { answer: { criteria: { incorrect: "Reject rounding" } } },
      questionOverrides: {
        old: { instructions: "Old" },
        new: { instructions: "New" },
      },
    },
  });
  expect(profile.settings.instructions).toBe("Keep this");
  expect(profile.settings.checks.answer.criteria).toEqual({
    ...first.settings.checks.answer.criteria,
    incorrect: "Reject rounding",
  });
  expect(profile.settings.questionOverrides.old?.instructions).toBe("Old");
});

it("rejects unknown override IDs before publishing or activating a profile", async () => {
  const { app, bankId } = await bankFixture();
  await expect(
    app.execute("jev.profiles.publish", {
      bankId,
      name: "Typo",
      settings: { questionOverrides: { qTypo: { instructions: "Ignored" } } },
    }),
  ).rejects.toThrow("qTypo");
  const detail = await app.execute("banks.get", { bankId });
  expect(detail.jevProfiles).toHaveLength(0);
  expect(detail.bank.activeJevProfileRevisionId).toBeUndefined();
});
