import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { createApplication } from "../src/application/application.js";
import { ConnectionService } from "../src/runtime/connections.js";
import { createRuntime } from "../src/runtime/index.js";
import { ProcessSupervisor } from "../src/runtime/process-supervisor.js";
import { fixtureAgent } from "./fixtures/application.js";

it.each(["Codex catalog", "Tableau session"] as const)(
  "resumes every repetition after repairing the %s",
  checkResume,
);

async function checkResume(setup: "Codex catalog" | "Tableau session") {
  const dataDirectory = await mkdtemp(join(tmpdir(), "aeh-setup-"));
  const runtime = createRuntime({ stateDirectory: dataDirectory });
  let repaired = false,
    launches = 0;
  vi.spyOn(ProcessSupervisor.prototype, "run").mockImplementation(
    async (spec) => {
      const catalog = spec.args.includes("--bundled");
      if (spec.args.includes("exec")) {
        launches++;
        await writeFile(join(spec.cwd, "answer.json"), '{"answer":42}');
      }
      return {
        exitCode: setup === "Codex catalog" && catalog && !repaired ? 1 : 0,
        stdout: catalog ? '{"models":[{"slug":"test"}]}' : "",
        stderr: "",
        interrupted: false,
        timedOut: false,
        outputLimited: false,
        durationMs: 1,
      };
    },
  );
  if (setup === "Tableau session") {
    vi.spyOn(ConnectionService.prototype, "materialize").mockImplementation(
      async () => ({
        env: {},
        secrets: [],
        mcp: ["tableau", "tableau1"].map((name) => ({
          name,
          command: "fixture",
          args: [],
          tools: ["query"],
          env: {
            AUTH: "pat",
            SERVER: "https://fixture.invalid",
            PAT_VALUE: repaired ? name : "shared",
          },
        })),
      }),
    );
  }
  const app = await createApplication({ dataDirectory, runtime });
  try {
    const bank = await app.execute("banks.create", {
      name: "Fixture",
      questions: [{ id: "q", text: "Answer?", expected: 42 }],
    });
    const {
      run: { id: runId },
    } = await app.execute("runs.launch", {
      bankRevisionId: bank.id,
      agent: fixtureAgent,
      repetitions: 2,
      limits: { concurrency: 1 },
    });
    await app.waitForIdle();
    const halted = await app.execute("runs.get", { runId });
    expect(launches).toBe(0);
    expect(halted.run.status).toBe("halted");
    expect(halted.attempts).toMatchObject([
      { status: "interrupted", notDispatched: true },
    ]);
    repaired = true;
    await app.execute("runs.control", { runId, action: "resume" });
    await app.waitForIdle();
    expect(launches).toBe(2);
    expect((await app.execute("runs.get", { runId })).progress.completed).toBe(
      2,
    );
  } finally {
    vi.restoreAllMocks();
    await app.close();
    await rm(dataDirectory, { recursive: true, force: true });
  }
}
