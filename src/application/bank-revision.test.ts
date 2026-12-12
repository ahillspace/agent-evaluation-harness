import { expect, it } from "vitest";
import { commandSchemas } from "../contracts.js";
import { Database } from "../storage/database.js";
import { CatalogService } from "./catalog.js";

it("rejects stale editor revisions without changing the latest questions or history", async () => {
  const db = new Database(":memory:");
  try {
    const catalog = new CatalogService(db);
    const input = {
      name: "Sales",
      questions: [{ id: "q1", text: "Total?", expected: 1, tags: [] }],
    };
    const original = await catalog.createBank(input);
    const bankId = original.bankId;
    const edit = commandSchemas["banks.revise"].parse({
      ...input,
      bankId,
      baseRevisionId: original.id,
    });
    const corrected = await catalog.reviseBank({
      ...edit,
      questions: [{ ...input.questions[0]!, expected: 2 }],
    });
    await expect(async () =>
      catalog.reviseBank({ ...edit, name: "Edited" }),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(db.require("bank", bankId).latestRevisionId).toBe(corrected.id);
    expect(db.list("bankRevision", { bankId })).toEqual([original, corrected]);
    expect((await catalog.reviseBank({ ...input, bankId })).number).toBe(3);
  } finally {
    db.close();
  }
});
