import { expect, it, vi } from "vitest";
import { ProcessSupervisor } from "./process-supervisor.js";

it("checks admission after waiting for a process slot and releases its lease on refusal", async () => {
  const launch = vi.fn(async () => {
    throw new Error("Unexpected dispatch");
  });
  const cleanup = vi.fn(async () => {});
  const supervisor = new ProcessSupervisor({
    maxConcurrentInvocations: 1,
    driver: {
      capabilities: { hardDescendantLimit: false },
      recover: async () => ({ recovered: 0 }),
      prepare: async () => {},
      launch,
      cleanup,
    },
  });
  await supervisor.recover();
  const reservation = await supervisor.reserve(1);
  let allowed = true;
  const rejected = new Error("Budget exhausted");
  const request = supervisor.run({
    executable: process.execPath,
    args: [],
    cwd: process.cwd(),
    beforeAdmission() {
      if (!allowed) throw rejected;
    },
  });
  allowed = false;
  reservation.release();
  await expect(request).rejects.toBe(rejected);
  expect(launch).not.toHaveBeenCalled();
  expect(cleanup).toHaveBeenCalledOnce();
  expect(supervisor.activeReservations).toBe(0);
  await supervisor.close();
});
