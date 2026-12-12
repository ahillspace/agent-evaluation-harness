import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { canonical } from "../../contracts/canonical.js";
import {
  targetSchema,
  type CredentialCleanup,
  type ExternalTargetConfig,
  type ExternalTargetInput,
  type ExternalTargetRecord,
} from "../../contracts.js";
import { writePrivateJson } from "../connection-storage.js";
import type { SecretStore } from "../secrets/store.js";

const storedTarget = z
  .object({
    id: z.string().min(1),
    name: z.string().min(1).max(200),
    target: targetSchema.refine((target) => target.kind === "external"),
  })
  .strict();
const storageSchema = z
  .object({
    version: z.literal(2),
    records: z.array(storedTarget),
    pendingDeletes: z.array(z.string()),
    retainedReferences: z.array(z.string()),
    pendingSample: z
      .object({
        attemptId: z.string().regex(/^sample_[0-9a-f-]{36}$/),
        reference: z.string(),
      })
      .strict()
      .optional(),
  })
  .strict();
type CatalogFile = z.infer<typeof storageSchema>;
import type { TargetCredentialBinding } from "./contracts.js";
export type { TargetCredentialBinding } from "./contracts.js";

class CredentialUnavailable extends Error {}
class CredentialCleanupPending extends Error {}

function assertPublicTarget(
  target: ExternalTargetConfig,
  credential: string | undefined,
): void {
  if (
    credential &&
    JSON.stringify(target).includes(JSON.stringify(credential).slice(1, -1))
  )
    throw new Error(
      "Credentials cannot appear in public external agent configuration.",
    );
}

function revision(record: z.infer<typeof storedTarget>) {
  return createHash("sha256").update(canonical(record)).digest("hex");
}

function requireRevision(
  expected: string | undefined,
  record?: z.infer<typeof storedTarget>,
) {
  if (expected !== undefined && (!record || expected !== revision(record)))
    throw Object.assign(
      new Error(
        "This external agent changed or was removed. Reopen the current entry to review it before saving or removing it.",
      ),
      { code: "invalid_state" },
    );
}

export class ExternalTargetCatalog {
  cleanupWarning?: string;
  private readonly filename: string;
  private mutation: Promise<unknown> = Promise.resolve();
  private samplePublished?: (attemptId: string) => Promise<boolean>;
  private runTargets: (reference: string) => Iterable<ExternalTargetConfig> =
    () => [];
  constructor(
    directory: string,
    private readonly secrets: SecretStore,
    private readonly validate: (
      target: ExternalTargetConfig,
    ) => ExternalTargetConfig,
    private readonly binding: (
      target: ExternalTargetConfig,
    ) => TargetCredentialBinding,
  ) {
    this.filename = path.join(directory, "external-targets.json");
  }
  private async read(): Promise<CatalogFile> {
    try {
      const raw: unknown = JSON.parse(await readFile(this.filename, "utf8"));
      const legacy = storageSchema
        .omit({ retainedReferences: true })
        .extend({ version: z.literal(1) })
        .safeParse(raw);
      return legacy.success
        ? { ...legacy.data, version: 2, retainedReferences: [] }
        : storageSchema.parse(raw);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT")
        return {
          version: 2,
          records: [],
          pendingDeletes: [],
          retainedReferences: [],
        };
      throw new Error(
        "External agent storage is unavailable or uses an unsupported format.",
      );
    }
  }
  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.mutation.then(operation, operation);
    this.mutation = next.catch(() => undefined);
    return next;
  }
  private identity(target: ExternalTargetConfig): string {
    const bound = this.binding(target).bind(undefined);
    return createHash("sha256")
      .update(
        canonical({
          adapterId: bound.adapterId,
          adapterVersion: bound.adapterVersion,
          configuration: bound.configuration,
        }),
      )
      .digest("hex");
  }
  setSnapshotReaders(
    read: (reference: string) => Iterable<ExternalTargetConfig>,
    samplePublished: (attemptId: string) => Promise<boolean>,
  ): void {
    this.runTargets = read;
    this.samplePublished = samplePublished;
  }
  private usedByRun(reference: string): boolean {
    for (const target of this.runTargets(reference))
      if (this.binding(target).reference === reference) return true;
    return false;
  }
  /** Keep replacement and deletion out of the gap between validation and commit. */
  withCredential<T>(
    target: ExternalTargetConfig,
    publish: () => T,
  ): Promise<T> {
    return this.serialize(async () => {
      await this.credential(target);
      return publish();
    });
  }
  private async recoverSample(file: CatalogFile) {
    const pending = file.pendingSample;
    if (!pending) return;
    if (!this.samplePublished)
      throw new Error("Sample snapshot recovery is unavailable.");
    if (await this.samplePublished(pending.attemptId))
      file.retainedReferences.push(pending.reference);
    delete file.pendingSample;
    await writePrivateJson(this.filename, file);
  }
  private async cleanup(file: CatalogFile): Promise<void> {
    await this.recoverSample(file);
    for (const reference of [...file.pendingDeletes]) {
      const referenced = file.records.some(
        (record) =>
          this.binding(record.target as ExternalTargetConfig).reference ===
          reference,
      );
      if (
        !referenced &&
        !file.retainedReferences.includes(reference) &&
        !this.usedByRun(reference)
      ) {
        try {
          if (await this.secrets.owns(reference))
            await this.secrets.delete(reference);
        } catch {
          this.cleanupWarning =
            "External agent credential cleanup is pending. Restore credential store access and restart to retry.";
          throw new CredentialCleanupPending(this.cleanupWarning);
        }
      }
      file.pendingDeletes = file.pendingDeletes.filter(
        (item) => item !== reference,
      );
      await writePrivateJson(this.filename, file);
    }
    this.cleanupWarning = undefined;
  }
  private async commit(file: CatalogFile): Promise<CredentialCleanup> {
    await writePrivateJson(this.filename, file);
    try {
      await this.cleanup(file);
      return {};
    } catch {
      return {
        cleanupWarning:
          "The catalog change was saved. Credential cleanup is pending and will be retried on restart.",
      };
    }
  }
  recover(): Promise<void> {
    return this.serialize(async () => {
      try {
        await this.cleanup(await this.read());
      } catch (error) {
        if (!(error instanceof CredentialCleanupPending)) throw error;
      }
    });
  }
  /** Published snapshots own their credential versions for the workspace lifetime. */
  retain(
    target: ExternalTargetConfig,
    sample?: { attemptId: string; publish: () => Promise<void> },
  ): Promise<void> {
    return this.serialize(async () => {
      const validated = this.validate(target);
      const binding = this.binding(validated);
      if (!binding.required) return sample?.publish();
      await this.credential(validated);
      const file = await this.read();
      await this.recoverSample(file);
      const reference = binding.reference!;
      if (file.retainedReferences.includes(reference)) return sample?.publish();
      // Only one publication can hold the catalog queue. A restart checks
      // the atomic rename before deciding whether this version has an owner.
      if (sample) {
        file.pendingSample = { reference, attemptId: sample.attemptId };
        await writePrivateJson(this.filename, file);
        await sample.publish();
        delete file.pendingSample;
      }
      file.retainedReferences.push(reference);
      await writePrivateJson(this.filename, file);
    });
  }
  private async public(
    record: CatalogFile["records"][number],
  ): Promise<ExternalTargetRecord> {
    const target = record.target as ExternalTargetConfig;
    const version = revision(record);
    try {
      this.validate(target);
    } catch (error) {
      if (!(error instanceof z.ZodError)) throw error;
      // Keep an unsafe legacy entry removable without redisplaying inline credentials.
      return {
        id: record.id,
        revision: version,
        name: record.name,
        target: { ...target, configuration: {} },
        hasCredentials: false,
      };
    }
    const binding = this.binding(target);
    return {
      id: record.id,
      revision: version,
      name: record.name,
      target,
      hasCredentials:
        !binding.required ||
        Boolean(
          binding.reference && (await this.secrets.owns(binding.reference)),
        ),
    };
  }
  async list(): Promise<ExternalTargetRecord[]> {
    return Promise.all(
      (await this.read()).records.map((record) => this.public(record)),
    );
  }
  async credential(target: ExternalTargetConfig): Promise<string | undefined> {
    const binding = this.binding(this.validate(target));
    if (!binding.required) return undefined;
    if (!binding.reference || !(await this.secrets.owns(binding.reference)))
      throw new CredentialUnavailable(
        "Rebind this external agent's credential in the current workspace before launch.",
      );
    try {
      const secret = z
        .object({
          version: z.literal(1),
          identity: z.string(),
          value: z.string().min(1),
        })
        .strict()
        .parse(JSON.parse(await this.secrets.read(binding.reference)));
      if (secret.identity !== this.identity(target))
        throw new Error("Credential binding mismatch");
      binding.validateCredential?.(secret.value);
      return secret.value;
    } catch {
      throw new CredentialUnavailable(
        "The external agent credential is unavailable. Rebind it before launch.",
      );
    }
  }
  async resolve(target: ExternalTargetConfig): Promise<ExternalTargetConfig> {
    const validated = this.validate(target);
    assertPublicTarget(validated, await this.credential(validated));
    return structuredClone(validated);
  }
  save(
    input: ExternalTargetInput,
  ): Promise<ExternalTargetRecord & CredentialCleanup> {
    return this.serialize(async () => {
      const name = z.string().trim().min(1).max(200).parse(input.name);
      const file = await this.read();
      const existing = input.id
        ? file.records.find((record) => record.id === input.id)
        : undefined;
      requireRevision(input.expectedRevision, existing);
      if (input.id && !existing)
        throw new Error("The external agent does not exist.");
      await this.cleanup(file);
      let target = this.validate({ ...input.target, name });
      const binding = this.binding(target);
      const current = existing?.target as ExternalTargetConfig | undefined;
      const previous = current && this.binding(current);
      const replacing = input.credential !== undefined;
      // A saved binding cannot transfer silently to a changed endpoint or configuration.
      if (
        binding.required &&
        !replacing &&
        current &&
        this.identity(target) !== this.identity(current)
      )
        throw new Error(
          "Re-enter the credential when changing external agent settings.",
        );
      let reference = previous?.reference;
      if (!existing && !replacing) reference = binding.reference;
      if (input.credential !== undefined) {
        if (!binding.required)
          throw new Error("This external agent does not use a credential.");
        if (
          !input.credential.trim() ||
          input.credential.length > 32_000 ||
          /[\r\n\0]/u.test(input.credential)
        )
          throw new Error(
            "Use a nonempty credential without control characters.",
          );
        assertPublicTarget(target, input.credential);
        binding.validateCredential?.(input.credential);
      }
      if (current && previous?.required && (replacing || !binding.required)) {
        const value = await this.credential(current).catch((error: unknown) => {
          // A missing credential or invalid legacy configuration must remain replaceable.
          if (
            error instanceof CredentialUnavailable ||
            error instanceof z.ZodError
          )
            return undefined;
          throw error;
        });
        assertPublicTarget(target, value);
      }
      if (input.credential !== undefined) {
        reference = await this.secrets.allocate();
        file.pendingDeletes.push(reference);
        await writePrivateJson(this.filename, file);
        await this.secrets.write(
          reference,
          JSON.stringify({
            version: 1,
            identity: this.identity(target),
            value: input.credential,
          }),
        );
      }
      target = binding.bind(binding.required ? reference : undefined);
      if (binding.required)
        assertPublicTarget(target, await this.credential(target));
      const record = { id: existing?.id ?? randomUUID(), name, target };
      file.records = file.records.filter((item) => item.id !== record.id);
      file.records.push(record);
      file.pendingDeletes = file.pendingDeletes.filter(
        (item) => item !== reference,
      );
      if (
        previous?.reference &&
        previous.reference !== (binding.required ? reference : undefined)
      )
        file.pendingDeletes.push(previous.reference);
      const result = await this.public(record);
      return { ...result, ...(await this.commit(file)) };
    });
  }
  delete(id: string, expectedRevision?: string): Promise<CredentialCleanup> {
    return this.serialize(async () => {
      const file = await this.read();
      const record = file.records.find((item) => item.id === id);
      requireRevision(expectedRevision, record);
      await this.cleanup(file);
      if (!record) throw new Error("The external agent does not exist.");
      const reference = this.binding(
        record.target as ExternalTargetConfig,
      ).reference;
      file.records = file.records.filter((item) => item.id !== id);
      if (reference) file.pendingDeletes.push(reference);
      return this.commit(file);
    });
  }
}
