import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  fixtureAgent,
  fixtureRuntime,
} from "../../tests/fixtures/application.js";
import { createApplication } from "./application.js";

it("preserves unstarted managed work after a discovery cleanup failure without blocking external work", async () => {
  const dataDirectory = await mkdtemp(join(tmpdir(), "aeh-discovery-cleanup-"));
  const runtime = fixtureRuntime({
    async execute({ target }) {
      if (target.kind === "managed") {
        Object.assign(runtime, { localCleanupBlocked: true });
        throw Object.assign(new Error("Process cleanup unresolved."), {
          code: "cleanup_failed",
          beforeAdmission: true,
        });
      }
      return { answer: 42, text: "42" };
    },
  });
  const app = await createApplication({ dataDirectory, runtime });
  try {
    const bank = await app.execute("banks.create", {
      name: "Test",
      questions: [{ id: "q", text: "Answer?", expected: 42 }],
    });
    const launch = () =>
      app.execute("runs.launch", {
        agent: fixtureAgent,
        bankRevisionId: bank.id,
      });
    const { run } = await launch();
    await app.waitForIdle();
    const view = await app.execute("runs.get", { runId: run.id });
    expect(view.run.status).toBe("halted");
    expect(view.results[0]?.status).toBe("interrupted");
    expect(view.allowedActions).not.toContain("resume");
    await expect(
      app.execute("runs.control", { runId: run.id, action: "resume" }),
    ).rejects.toMatchObject({ code: "cleanup_failed" });
    await expect(launch()).rejects.toMatchObject({ code: "cleanup_failed" });
    expect((await app.execute("runs.list", {})).total).toBe(1);
    const external = await app.execute("runs.launch", {
      bankRevisionId: bank.id,
      target: {
        kind: "external",
        adapterId: "session",
        adapterVersion: 1,
        name: "Fixture",
        configuration: {},
      },
    });
    await app.waitForIdle();
    expect(
      (await app.execute("runs.get", { runId: external.run.id })).run.status,
    ).toBe("completed");
  } finally {
    await app.close();
    await rm(dataDirectory, { recursive: true, force: true });
  }
});
