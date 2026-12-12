/** Storage must stay open until all workers settle, even if a stop request fails. */
export async function stopAndDrain(
  jobs: ReadonlyMap<string, Promise<void>>,
  requestStop: (id: string) => void,
): Promise<void> {
  const failures: unknown[] = [];
  for (const id of jobs.keys()) {
    try {
      requestStop(id);
    } catch (error) {
      failures.push(error);
    }
  }
  for (const result of await Promise.allSettled(jobs.values())) {
    if (result.status === "rejected") failures.push(result.reason);
  }
  if (failures.length)
    throw new AggregateError(failures, "Unable to shut down all jobs cleanly.");
}
