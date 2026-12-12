export function rowSearchBudget() {
  return { remaining: 1_000_000 };
}

/** Assign every left row to a distinct right row, which may include unused cutoff ties. */
export function rowsMatch(
  count: number,
  compatible: (left: number, right: number) => boolean,
  candidates = count,
  budget = rowSearchBudget(),
): boolean {
  if (count > candidates) return false;
  const owners = new Int32Array(candidates).fill(-1);
  const assignments = new Int32Array(count).fill(-1);
  const cache = new Map<number, boolean>();
  for (let start = 0; start < count; start++) {
    const queue = [start];
    const seenLeft = new Set([start]);
    const parent = new Int32Array(candidates).fill(-1);
    let free = -1;
    for (let cursor = 0; cursor < queue.length && free < 0; cursor++) {
      const left = queue[cursor]!;
      for (let right = 0; right < candidates; right++) {
        if (--budget.remaining < 0)
          throw new Error("Row assignment exceeds the bounded search budget.");
        if (parent[right] !== -1) continue;
        const key = left * candidates + right;
        if (!cache.has(key)) cache.set(key, compatible(left, right));
        if (!cache.get(key)) continue;
        parent[right] = left;
        const owner = owners[right]!;
        if (owner < 0) {
          free = right;
          break;
        }
        if (!seenLeft.has(owner)) {
          seenLeft.add(owner);
          queue.push(owner);
        }
      }
    }
    if (free < 0) return false;
    while (free >= 0) {
      const left = parent[free]!;
      const previous = assignments[left]!;
      owners[free] = left;
      assignments[left] = free;
      free = previous;
    }
  }
  return true;
}
