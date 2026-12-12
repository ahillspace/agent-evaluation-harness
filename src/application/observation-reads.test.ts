import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect, it, vi } from "vitest";
import {
  fixtureAgent,
  fixtureRuntime,
} from "../../tests/fixtures/application.js";
import { Database } from "../storage/database.js";
import { createApplication } from "./application.js";

it("reads run evidence once per command and refreshes it after an attempt settles", async () => {
  const dataDirectory = await mkdtemp(join(tmpdir(), "aeh-read-once-"));
  let start!: () => void, finish!: () => void;
  const started = new Promise<void>((resolve) => {
    start = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const app = await createApplication({
    dataDirectory,
    runtime: fixtureRuntime({
      async execute() {
        start();
        await gate;
        return {
          answer: 42,
          text: "42",
          usage: { inputTokens: 17, outputTokens: 5 },
        };
      },
    }),
  });
  try {
    const bank = await app.execute("banks.create", {
      name: "Test",
      questions: [{ id: "a", text: "Count?", expected: 42 }],
    });
    const {
      run: { id: runId },
    } = await app.execute("runs.launch", {
      agent: fixtureAgent,
      bankRevisionId: bank.id,
    });
    await started;
    const get = vi.spyOn(Database.prototype, "get");
    const list = vi.spyOn(Database.prototype, "list");
    const attempts = vi.spyOn(Database.prototype, "attemptSummaries");
    const jev = vi.spyOn(Database.prototype, "jevSummaries");
    const grades = vi.spyOn(Database.prototype, "assessmentSummaries");
    const checkReads = (listing = false) => {
      expect
        .soft(get.mock.calls.filter(([kind]) => kind === "run"))
        .toHaveLength(listing ? 0 : 1);
      expect
        .soft(list.mock.calls.filter(([kind]) => kind === "result"))
        .toHaveLength(1);
      expect.soft(attempts).toHaveBeenCalledTimes(1);
      expect.soft(jev).toHaveBeenCalledTimes(1);
      expect.soft(grades.mock.calls.length).toBeLessThanOrEqual(1);
      vi.clearAllMocks();
    };
    const pending = await app.execute("runs.get", { runId });
    expect(pending.attempts[0]?.status).toBe("running");
    expect(pending.performance?.target.reporting?.inputTokens.pending).toBe(1);
    checkReads();
    finish();
    await app.waitForIdle();
    vi.clearAllMocks();
    const completed = await app.execute("runs.observe", {
      runId,
      includeEvents: false,
    });
    expect(completed.run).not.toHaveProperty("manifest");
    expect(completed.metrics?.outcome?.correct).toBe(1);
    expect(completed.attempts[0]?.usage?.inputTokens).toBe(17);
    expect(completed.performance?.target.inputTokens).toBe(17);
    expect(completed.metrics?.tokens.input.value).toBe(17);
    checkReads();
    const page = await app.execute("runs.list", {});
    expect(page.runs[0]?.performance).toEqual(completed.performance);
    checkReads(true);
    await app.execute("runs.observe", { runId });
    checkReads();
  } finally {
    finish();
    vi.restoreAllMocks();
    await app.close();
    await rm(dataDirectory, { recursive: true, force: true });
  }
});
