import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { ProcessSupervisor } from "./process-supervisor.js";

const catalogSchema = z
  .object({
    models: z.array(z.object({ slug: z.string().min(1) }).passthrough()).min(1),
  })
  .passthrough();

type SourceCatalog = {
  catalog: z.infer<typeof catalogSchema>;
  sourceCliVersion: string;
  sourceSha256: string;
};

/** Codex model metadata overrides feature flags, so native mode needs an invocation-local catalog. */
export class CodexNativeCatalog {
  private source?: SourceCatalog;
  constructor(
    private readonly supervisor: Pick<ProcessSupervisor, "run">,
    private readonly workingDirectory: string,
  ) {}

  private async load(
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<SourceCatalog> {
    if (this.source) return this.source;
    await mkdir(this.workingDirectory, { recursive: true });
    const options = {
      executable: "codex",
      cwd: this.workingDirectory,
      signal,
      timeoutMs: Math.min(timeoutMs, 15_000),
      maxOutputBytes: 8_000_000,
      processLimit: 3,
    };
    const [exported, version] = await Promise.all([
      this.supervisor.run({
        ...options,
        args: ["debug", "models", "--bundled"],
      }),
      this.supervisor.run({ ...options, args: ["--version"] }),
    ]);
    if (
      [exported, version].some(
        (result) =>
          result.exitCode !== 0 ||
          result.interrupted ||
          result.timedOut ||
          result.outputLimited,
      )
    )
      throw new Error(
        "Codex native mode requires a complete installed model catalog from codex debug models --bundled.",
      );
    let parsed: unknown;
    try {
      parsed = JSON.parse(exported.stdout);
    } catch {
      throw new Error("Codex returned an invalid bundled model catalog.");
    }
    const catalog = catalogSchema.safeParse(parsed);
    if (!catalog.success)
      throw new Error("Codex returned an invalid bundled model catalog.");
    // Cache only completed exports: one caller's cancellation cannot poison other invocations.
    return (this.source = {
      catalog: catalog.data,
      sourceCliVersion: version.stdout.trim(),
      sourceSha256: createHash("sha256").update(exported.stdout).digest("hex"),
    });
  }

  private selected(source: SourceCatalog, model: string) {
    const matches = source.catalog.models.filter((item) => item.slug === model);
    if (matches.length !== 1)
      throw new Error(
        `No installed Codex model metadata for ${model}. Native mode requires an exact bundled model ID; update Codex and restart the engine, or use Code Mode.`,
      );
    return matches[0]!;
  }

  async validate(
    model: string,
    timeoutMs = 15_000,
    signal?: AbortSignal,
  ): Promise<void> {
    this.selected(await this.load(timeoutMs, signal), model);
  }

  async prepare(input: {
    model: string;
    directory: string;
    timeoutMs: number;
    signal?: AbortSignal;
  }): Promise<string> {
    const source = await this.load(input.timeoutMs, input.signal);
    const catalog = structuredClone(source.catalog);
    const selected = this.selected({ ...source, catalog }, input.model);
    selected.tool_mode = "direct";
    selected.apply_patch_tool_type = null;
    selected.experimental_supported_tools = [];
    const serialized = JSON.stringify(catalog);
    await mkdir(input.directory, { recursive: true });
    const file = path.join(input.directory, "native-model-catalog.json");
    await writeFile(file, serialized, { mode: 0o600 });
    await writeFile(
      path.join(input.directory, "native-model-catalog-provenance.json"),
      JSON.stringify({
        model: input.model,
        sourceCommand: ["codex", "debug", "models", "--bundled"],
        sourceCliVersion: source.sourceCliVersion,
        sourceSha256: source.sourceSha256,
        nativeSha256: createHash("sha256").update(serialized).digest("hex"),
        changedFields: [
          "tool_mode",
          "apply_patch_tool_type",
          "experimental_supported_tools",
        ],
      }),
      { mode: 0o600 },
    );
    return file;
  }
}
