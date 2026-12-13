import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { isCleanupAdmissionError } from "../contracts/execution-failure.js";
import type { ProcessSupervisor } from "./process-supervisor.js";

const catalogSchema = z
  .object({
    models: z
      .array(
        z
          .object({
            slug: z.string().min(1),
            supported_reasoning_levels: z
              .array(z.object({ effort: z.string().min(1) }).passthrough())
              .optional(),
          })
          .passthrough(),
      )
      .min(1),
  })
  .passthrough();

type SourceCatalog = {
  catalog: z.infer<typeof catalogSchema>;
  sourceCliVersion: string;
  sourceSha256: string;
};

type ModelSettings = { codeMode?: boolean; reasoningEffort?: string };

/** Codex model metadata overrides feature flags, so each mode needs an invocation-local catalog. */
export class CodexModelCatalog {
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
    const results = await Promise.allSettled([
      this.supervisor.run({
        ...options,
        args: ["debug", "models", "--bundled"],
      }),
      this.supervisor.run({ ...options, args: ["--version"] }),
    ]);
    // A failed cleanup keeps the invocation checkpoint open.
    // Report a refusal only if neither command left unresolved resources.
    let refusal: unknown;
    for (const result of results) {
      if (
        result.status !== "rejected" ||
        result.reason?.code !== "cleanup_failed"
      )
        continue;
      if (!isCleanupAdmissionError(result.reason)) throw result.reason;
      refusal ??= result.reason;
    }
    if (refusal) throw refusal;
    const [catalogResult, versionResult] = results;
    if (catalogResult.status === "rejected") throw catalogResult.reason;
    if (versionResult.status === "rejected") throw versionResult.reason;
    const exported = catalogResult.value,
      version = versionResult.value;
    if (exported.interrupted || version.interrupted) signal?.throwIfAborted();
    if (
      [exported, version].some(
        (result) =>
          result.exitCode !== 0 ||
          result.interrupted ||
          result.timedOut ||
          result.outputLimited ||
          result.invalidOutput,
      )
    )
      throw new Error(
        "Codex requires a complete installed model catalog from codex debug models --bundled.",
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

  private selectModels(
    catalog: SourceCatalog["catalog"],
    model: string,
    { codeMode, reasoningEffort }: ModelSettings,
  ) {
    const matches = catalog.models.filter((item) => item.slug === model);
    if (codeMode === false && matches.length !== 1)
      throw new Error(
        `No installed Codex model metadata for ${model}. Native mode requires an exact bundled model ID; update Codex and restart the engine, or use Code Mode.`,
      );
    const levels = matches[0]?.supported_reasoning_levels?.map(
      ({ effort }) => effort,
    );
    if (reasoningEffort && levels && !levels.includes(reasoningEffort))
      throw new Error(
        `Codex does not support reasoning effort ${reasoningEffort} for ${model}. ${levels.length ? `Choose one of ${levels.join(", ")}.` : "Omit reasoningEffort."}`,
      );
    // Code Mode accepts provider aliases, so scrub all possible catalog matches.
    return codeMode === false ? matches : catalog.models;
  }

  async validate(model: string, settings: ModelSettings): Promise<void> {
    const source = await this.load(15_000);
    this.selectModels(source.catalog, model, settings);
  }

  async prepare(input: {
    model: string;
    directory: string;
    codeMode: boolean;
    reasoningEffort?: string;
    timeoutMs: number;
    signal?: AbortSignal;
  }): Promise<string> {
    const source = await this.load(input.timeoutMs, input.signal);
    const catalog = structuredClone(source.catalog);
    for (const selected of this.selectModels(catalog, input.model, input)) {
      selected.tool_mode = input.codeMode ? "code_mode_only" : "direct";
      selected.apply_patch_tool_type = null;
      selected.experimental_supported_tools = [];
    }
    const serialized = JSON.stringify(catalog);
    await mkdir(input.directory, { recursive: true });
    const file = path.join(
      input.directory,
      input.codeMode ? "code-model-catalog.json" : "native-model-catalog.json",
    );
    await writeFile(file, serialized, { mode: 0o600 });
    if (input.codeMode) return file;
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
