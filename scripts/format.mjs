import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

// Prettier honors .gitignore for the default workspace. For a custom one,
// split just its ancestor directories so its name never becomes a glob.
function formatPaths() {
  const configured = process.env.AEH_DATA_DIRECTORY;
  if (!configured || !existsSync(configured)) return ["."];
  const workspace = relative(realpathSync("."), realpathSync(configured));
  if (
    isAbsolute(workspace) ||
    workspace === ".." ||
    workspace.startsWith(".." + sep)
  )
    return ["."];
  if (!workspace) throw new Error("Cannot format the workspace directory.");
  const paths = [];
  let directory = ".";
  for (const part of workspace.split(sep)) {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.name !== part && !entry.isSymbolicLink())
        paths.push("./" + join(directory, entry.name));
    }
    directory = join(directory, part);
  }
  return paths;
}

const result = spawnSync(
  process.execPath,
  [
    fileURLToPath(import.meta.resolve("prettier/bin/prettier.cjs")),
    ...process.argv.slice(2),
    "--ignore-unknown",
    // Splitting the tree can produce individual empty directories.
    "--no-error-on-unmatched-pattern",
    ...formatPaths(),
  ],
  { stdio: "inherit" },
);
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
