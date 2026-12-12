import { randomUUID } from "node:crypto";
import { link, rm, writeFile } from "node:fs/promises";

/** Recovery reads only .json files. Linking publishes all bytes without replacing an existing owner. */
export async function publishLease(filename: string, record: object) {
  const staging = `${filename}.${randomUUID()}.tmp`;
  try {
    await writeFile(staging, JSON.stringify(record), {
      flag: "wx",
      mode: 0o600,
    });
    await link(staging, filename);
  } finally {
    await rm(staging, { force: true });
  }
}
