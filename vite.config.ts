import { existsSync, readdirSync } from "node:fs";
import { relative, resolve, sep } from "node:path";
import { normalizePath } from "vite";
import { defaultExclude, defaultInclude, defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";

const buildId = new Date().toISOString();
const workspace = resolve(process.env.AEH_DATA_DIRECTORY ?? ".aeh");
function contents(directory: string) {
  return normalizePath(directory).replace(/([*?()[\]{}!+@|])/g, "\\$1") + "/**";
}
const defaultWorkspace = "**/.aeh/**";

// An older engine may have saved a workspace here under a different environment.
function checkBuildOutput(directory: string) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.name === "workspace.sqlite" || entry.name === "engine-owner.lock")
      throw new Error(
        `Move the workspace at ${directory} outside the web build output before rebuilding. Set AEH_DATA_DIRECTORY to its new location.`,
      );
    if (entry.isDirectory()) checkBuildOutput(resolve(directory, entry.name));
  }
}

export default defineConfig({
  test: {
    include: defaultInclude.map((pattern) => "{src,tests}/" + pattern),
    exclude: [
      ...defaultExclude,
      defaultWorkspace,
      contents(relative(process.cwd(), workspace)),
    ],
  },
  // Vite serves public files without applying server.fs.deny.
  publicDir: false,
  define: { __AEH_BUILD_ID__: JSON.stringify(buildId) },
  plugins: [
    react(),
    {
      name: "protect-workspace",
      apply: "build",
      configResolved({ root, build }) {
        const output = resolve(root, build.outDir);
        if (build.write && existsSync(output)) checkBuildOutput(output);
      },
    },
    {
      name: "build-identity",
      generateBundle() {
        this.emitFile({
          type: "asset",
          fileName: "build.json",
          source: JSON.stringify({ buildId }),
        });
      },
    },
  ],
  server: {
    host: "127.0.0.1",
    port: 5181,
    strictPort: true,
    fs: {
      // Setting deny replaces Vite's defaults. Keep its sensitive file rules.
      deny: [
        ".env",
        ".env.*",
        "*.{crt,pem}",
        "**/.git/**",
        defaultWorkspace,
        contents(workspace),
      ],
    },
    watch: {
      // The watcher normalizes glob escapes. Match the configured path literally.
      ignored: [
        defaultWorkspace,
        (file) => {
          const path = resolve(file);
          return path === workspace || path.startsWith(workspace + sep);
        },
      ],
    },
    proxy: { "/api": "http://127.0.0.1:4381" },
  },
  build: { outDir: "web-dist", emptyOutDir: true },
});
