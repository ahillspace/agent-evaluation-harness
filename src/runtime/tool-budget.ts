import { writeFileSync } from "node:fs";
import path from "node:path";

// Native calls and MCP helpers reserve slots in the same invocation directory.
// Each participant can skip slots it already knows are taken.
export function createToolAllowance({
  directory,
  maxTurns,
}: {
  directory: string;
  maxTurns: number;
}): () => boolean {
  let nextSlot = 0;
  return () => {
    while (nextSlot < maxTurns) {
      try {
        writeFileSync(path.join(directory, String(nextSlot++)), "", {
          flag: "wx",
          mode: 0o600,
        });
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
    }
    return false;
  };
}
