import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, realpathSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const configured = process.env.AEH_DATA_DIRECTORY;
const workspace =
  configured && existsSync(configured)
    ? relative(realpathSync("."), realpathSync(configured)) || "."
    : undefined;

// Split only workspace ancestors into literal paths, keeping Prettier arguments short.
function formatPaths(directory = ".") {
  const entries =
    directory === workspace
      ? []
      : readdirSync(directory, { withFileTypes: true });
  if (
    directory === workspace ||
    entries.some(
      ({ name }) => name === "workspace.sqlite" || name === "engine-owner.lock",
    )
  ) {
    if (directory === ".")
      throw new Error("Cannot format the workspace directory.");
    return [];
  }
  const paths = [];
  let split = false;
  for (const entry of entries) {
    if (
      entry.isSymbolicLink() ||
      [".git", "node_modules", ".aeh"].includes(entry.name)
    )
      continue;
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      const children = formatPaths(path);
      if (children !== undefined) {
        split = true;
        paths.push(...children);
        continue;
      }
    }
    paths.push("./" + path);
  }
  return split ? paths : undefined;
}

const result = spawnSync(
  process.execPath,
  [
    fileURLToPath(import.meta.resolve("prettier/bin/prettier.cjs")),
    ...process.argv.slice(2),
    "--ignore-unknown",
    // Splitting the tree can produce individual empty directories.
    "--no-error-on-unmatched-pattern",
    ...(formatPaths() ?? ["."]),
  ],
  { stdio: "inherit" },
);
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
