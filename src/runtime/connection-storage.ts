import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { jsonSchema, type CredentialCleanup } from "../contracts.js";
import type { SecretStore } from "./secrets/store.js";

export const storedConnectionSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    provider: z.string(),
    settings: z.record(jsonSchema),
    credentialFields: z.array(z.string()),
    hasCredentials: z.boolean(),
    secretReference: z.string().optional(),
  })
  .strict();
export type StoredConnection = z.infer<typeof storedConnectionSchema>;
export const connectionFileSchema = z
  .object({
    version: z.literal(2),
    records: z.array(storedConnectionSchema),
    pendingDeletes: z.array(z.string()),
  })
  .strict();
export type ConnectionFile = z.infer<typeof connectionFileSchema>;
const cleanupWarning =
  "Connection credential cleanup is pending. Check access to the credential store and workspace, then restart to retry cleanup.";

export async function writePrivateJson(
  filename: string,
  value: unknown,
): Promise<void> {
  await mkdir(path.dirname(filename), { recursive: true });
  const temporary = `${filename}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify(value, null, 2), {
      mode: 0o600,
      flag: "wx",
    });
    await rename(temporary, filename);
  } finally {
    await rm(temporary, { force: true });
  }
}

export class ConnectionStorage {
  readonly filename: string;
  constructor(directory: string) {
    this.filename = path.join(directory, "connections.json");
  }
  async raw(): Promise<unknown> {
    try {
      return JSON.parse(await readFile(this.filename, "utf8")) as unknown;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT")
        return { version: 2, records: [], pendingDeletes: [] };
      throw error;
    }
  }
  async read(): Promise<ConnectionFile> {
    const parsed = connectionFileSchema.safeParse(await this.raw());
    if (!parsed.success)
      throw new Error(
        "Connection storage requires recovery or uses an unsupported format. Restart the app before changing connections.",
      );
    return parsed.data;
  }
  async write(value: ConnectionFile): Promise<void> {
    connectionFileSchema.parse(value);
    await writePrivateJson(this.filename, value);
  }
  async publish(
    file: ConnectionFile,
    secrets: SecretStore,
  ): Promise<CredentialCleanup> {
    await this.write(file);
    // Publication is final. A later journal write failure also leaves a retryable intent.
    return this.cleanup(file, secrets).catch(() => ({ cleanupWarning }));
  }
  async cleanup(
    file: ConnectionFile,
    secrets: SecretStore,
  ): Promise<CredentialCleanup> {
    for (const reference of [...file.pendingDeletes]) {
      // Copied workspaces cannot delete credentials belonging to the source workspace.
      if (await secrets.owns(reference)) {
        try {
          await secrets.delete(reference);
        } catch {
          return { cleanupWarning };
        }
      }
      file.pendingDeletes = file.pendingDeletes.filter(
        (item) => item !== reference,
      );
      await this.write(file);
    }
    return {};
  }
}
