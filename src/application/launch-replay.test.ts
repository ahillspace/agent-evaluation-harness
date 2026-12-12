import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  fixtureAgent,
  fixtureRuntime,
} from "../../tests/fixtures/application.js";
import { judgeSchema, launchSchema, researchSchema } from "../contracts.js";
import { digest } from "../domain/identity.js";
import { Database } from "../storage/database.js";
import { createApplication } from "./application.js";

it("replays launches hashed with disabled judge agents without freezing the agents in new configurations", async () => {
  const dataDirectory = await mkdtemp(join(tmpdir(), "launch-replay-"));
  const runtime = fixtureRuntime({
    researcher: async () => ({
      conversationId: "fake",
      message: "stop",
      control: "stop",
      disposition: "keep",
    }),
  });
  let app = await createApplication({ dataDirectory, runtime });
  try {
    const bank = await app.execute("banks.create", {
      name: "Test",
      questions: [{ id: "q", text: "Q", expected: 42 }],
    });
    const input = {
      bankRevisionId: bank.id,
      agent: fixtureAgent,
      judge: { enabled: false, agent: { ...fixtureAgent, model: "disabled" } },
    };
    const research = {
      baseline: input,
      researcher: fixtureAgent,
      objective: "Study",
    };
    const { run } = await app.execute<"runs.launch">("runs.launch", input);
    await app.waitForIdle();
    const { session } = await app.execute<"research.launch">(
      "research.launch",
      research,
    );
    await app.waitForIdle();
    expect(run.manifest.judge).not.toHaveProperty("agent");
    expect(session.configuration.baseline.judge).not.toHaveProperty("agent");
    await app.close();

    // Prior releases hashed the full normalized request, including disabled agents.
    const keyed = { ...input, idempotencyKey: "prior" };
    const keyedResearch = {
      ...research,
      baseline: keyed,
      idempotencyKey: "prior",
    };
    const oldRun = {
      ...launchSchema.parse(keyed),
      judge: judgeSchema.parse(input.judge),
    };
    const oldResearch = {
      ...researchSchema.parse(keyedResearch),
      baseline: oldRun,
    };
    const db = new Database(join(dataDirectory, "workspace.sqlite"));
    try {
      db.remember("run:prior", digest(oldRun), "run", run.id);
      db.remember(
        "research:prior",
        digest(oldResearch),
        "research",
        session.id,
      );
    } finally {
      db.close();
    }
    app = await createApplication({ dataDirectory, runtime });
    expect(
      (await app.execute<"runs.launch">("runs.launch", keyed)).run.id,
    ).toBe(run.id);
    expect(
      (await app.execute<"research.launch">("research.launch", keyedResearch))
        .session.id,
    ).toBe(session.id);
    await expect(
      app.execute<"runs.launch">("runs.launch", {
        ...keyed,
        judge: { enabled: false },
      }),
    ).rejects.toMatchObject({ code: "idempotency_conflict" });
  } finally {
    await app.close();
    await rm(dataDirectory, { recursive: true, force: true });
  }
});

it.each([false, true])(
  "publishes only active judge agents from legacy runs (enabled %s)",
  async (enabled) => {
    const dataDirectory = await mkdtemp(join(tmpdir(), "blueprint-upgrade-"));
    const runtime = fixtureRuntime();
    let app = await createApplication({ dataDirectory, runtime });
    try {
      const bank = await app.execute("banks.create", {
        name: "Bank",
        questions: [{ id: "q", text: "Question", expected: 42 }],
      });
      const { run } = await app.execute("runs.launch", {
        agent: fixtureAgent,
        bankRevisionId: bank.id,
      });
      await app.waitForIdle();
      await app.close();

      const settings = {
        enabled,
        instructions: "Saved rubric",
        evidenceRequirement: "answer" as const,
      };
      const judge = {
        ...settings,
        agent: enabled
          ? fixtureAgent
          : { ...fixtureAgent, settings: { apiKey: "synthetic" } },
      };
      const manifest = { ...run.manifest, judge, digest: "" };
      manifest.digest = digest(manifest);
      const runId = "prior-run";
      const db = new Database(join(dataDirectory, "workspace.sqlite"));
      try {
        db.insert("run", { ...db.require("run", run.id), id: runId, manifest });
      } finally {
        db.close();
      }
      app = await createApplication({ dataDirectory, runtime });
      const blueprint = await app.execute("blueprints.save", {
        runId,
        name: "New copy",
      });
      expect(blueprint.judge).toStrictEqual(enabled ? judge : settings);
      const workspace = await app.execute("workspace.get", {});
      expect(workspace.blueprints).toEqual([blueprint]);
      expect((await app.execute("runs.get", { runId })).run.manifest).toEqual(
        manifest,
      );
    } finally {
      await app.close();
      await rm(dataDirectory, { recursive: true, force: true });
    }
  },
);
