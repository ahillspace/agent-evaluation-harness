import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import {
  fixtureAgent,
  fixtureRuntime,
} from "../../tests/fixtures/application.js";
import { createApplication } from "./application.js";

it("rejects a baseline-only replay key before preparing research, but accepts both keys", async () => {
  const dataDirectory = await mkdtemp(join(tmpdir(), "research-key-"));
  const runtime = fixtureRuntime({
    researcher: async () => ({
      conversationId: "fixture",
      message: "Stop",
      control: "stop",
      disposition: "keep",
    }),
  });
  const resolve = vi.spyOn(runtime, "resolveAgent");
  const app = await createApplication({ dataDirectory, runtime });
  try {
    const bank = await app.execute("banks.create", {
      name: "Test",
      questions: [{ id: "a", text: "Question", expected: 42 }],
    });
    const input = {
      baseline: {
        bankRevisionId: bank.id,
        agent: fixtureAgent,
        idempotencyKey: "nested",
      },
      researcher: fixtureAgent,
      objective: "Study",
    };
    await expect(app.execute("research.launch", input)).rejects.toMatchObject({
      code: "invalid_input",
      message: expect.stringMatching(/top-level idempotencyKey/),
    });
    expect(resolve).not.toHaveBeenCalled();
    const keyed = { ...input, idempotencyKey: "session" };
    const { session } = await app.execute<"research.launch">(
      "research.launch",
      keyed,
    );
    await app.waitForIdle();
    expect(
      (await app.execute<"research.launch">("research.launch", keyed)).session
        .id,
    ).toBe(session.id);
    expect((await app.execute("workspace.get", {})).totalRuns).toBe(1);
  } finally {
    await app.close();
    await rm(dataDirectory, { recursive: true, force: true });
  }
});
