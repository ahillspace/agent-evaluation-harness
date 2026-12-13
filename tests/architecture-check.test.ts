import { describe, expect, it } from "vitest";
import { inspectSource } from "../scripts/architecture-check.mjs";

describe("enforced ownership boundaries", () => {
  it("allows presentation to consume shared contracts", () => {
    expect(
      inspectSource(
        "src/web/setup.tsx",
        "import type { AgentConfig } from '../contracts.js';",
      ),
    ).toEqual([]);
    expect(
      inspectSource(
        "src/web/setup.tsx",
        "type Agent = import('../contracts.js').AgentConfig;",
      ),
    ).toEqual([]);
  });

  it("rejects presentation that reaches storage through any import form", () => {
    for (const source of [
      "import { Store } from '../storage/store.js';",
      "export { Store } from '../storage/store.js';",
      "await import('../storage/store.js');",
      "type Store = import('../storage/store.js').Store;",
      "type Storage = typeof import('../storage/store.js');",
      "require('../storage/store.js');",
    ])
      expect(inspectSource("src/web/setup.tsx", source)).toContainEqual(
        expect.stringContaining("web cannot import storage"),
      );
  });

  it("keeps concrete runtime implementations outside application services", () => {
    expect(
      inspectSource(
        "src/application/runs.ts",
        "import { Runtime } from '../runtime/index.js';",
      ),
    ).toContainEqual(
      expect.stringContaining("application cannot import runtime"),
    );
  });

  it("rejects an unclassified module or a dependency on the previous repository", () => {
    expect(
      inspectSource("src/helpers.ts", "export const n = 1;"),
    ).toContainEqual(expect.stringContaining("Unclassified production module"));
    expect(
      inspectSource(
        "src/domain/rules.ts",
        "import { Old } from '@tableau-autoresearch/contracts';",
      ),
    ).toContainEqual(expect.stringContaining("previous repository"));
    expect(
      inspectSource(
        "src/domain/rules.ts",
        "import '../../../../../outside.js';",
      ),
    ).toContainEqual(expect.stringContaining("outside src"));
  });

  it("prevents Node APIs and unreviewable dynamic imports in presentation", () => {
    expect(
      inspectSource("src/web/setup.tsx", "import fs from 'node:fs';"),
    ).toContainEqual(expect.stringContaining("Node APIs"));
    expect(
      inspectSource("src/web/setup.tsx", "await import(moduleName);"),
    ).toContainEqual(expect.stringContaining("computed import"));
  });

  it("allows the composition root to wire concrete implementations", () => {
    expect(
      inspectSource(
        "src/server.ts",
        "import { Runtime } from './runtime/index.js'; import { Application } from './application/index.js';",
      ),
    ).toEqual([]);
  });

  it("keeps credential storage independent of process ownership", () => {
    expect(
      inspectSource(
        "src/runtime/secrets/keychain.ts",
        "import { ProcessSupervisor } from '../process-supervisor.js';",
      ),
    ).toContainEqual(expect.stringContaining("Credential infrastructure"));
    expect(
      inspectSource(
        "src/runtime/processes/windows.ts",
        "import { SecretStore } from '../secrets/store.js';",
      ),
    ).toContainEqual(expect.stringContaining("Process infrastructure"));
    expect(
      inspectSource(
        "src/runtime/connections.ts",
        "import { Driver } from './processes/windows.js';",
      ),
    ).toContainEqual(expect.stringContaining("Connection services"));
  });

  it("confines concrete platform wiring to runtime composition", () => {
    expect(
      inspectSource(
        "src/runtime/harness.ts",
        "import { WindowsProcessDriver } from './processes/windows.js';",
      ),
    ).toContainEqual(expect.stringContaining("Platform implementations"));
    expect(
      inspectSource(
        "src/runtime/process-supervisor.ts",
        "import { KeychainSecretStore } from './secrets/keychain.js';",
      ),
    ).toContainEqual(expect.stringContaining("shared coordinator"));
    expect(
      inspectSource(
        "src/runtime/platform.ts",
        "import { WindowsProcessDriver } from './processes/windows.js'; import { KeychainSecretStore } from './secrets/keychain.js';",
      ),
    ).toEqual([]);
  });

  it("rejects operating system decisions in provider and shared service code", () => {
    for (const source of [
      "if (process.platform === 'win32') run();",
      "if (process['platform'] === 'darwin') run();",
      "import { platform as os } from 'node:os';",
      "import system from 'node:os'; system.platform();",
      "import * as system from 'os'; system['type']();",
      "import { platform as current } from 'node:process';",
      "import proc from 'node:process'; proc.platform;",
      "const {platform: current} = process;",
      "import system from 'node:os'; const {type} = system;",
    ]) {
      expect(inspectSource("src/runtime/harness.ts", source)).toContainEqual(
        expect.stringContaining("Operating system selection"),
      );
    }
    expect(
      inspectSource(
        "src/runtime/harness.ts",
        "import system from 'node:os'; import { tmpdir } from 'os'; system.homedir(); tmpdir(); const { platform } = options;",
      ),
    ).toEqual([]);
    expect(
      inspectSource(
        "src/runtime/commands.ts",
        "if (process.platform === 'win32') resolveLauncher();",
      ),
    ).toEqual([]);
    expect(
      inspectSource(
        "src/runtime/platform.ts",
        "if (process.platform === 'darwin') createDriver();",
      ),
    ).toEqual([]);
  });

  it("checks the OS binding without rejecting shadowing locals", () => {
    const source = `
      import os from "node:os";
      import * as environment from "node:process";
      os.homedir();
      function classify(os: { type: string }) { return os.type; }
      function read(environment: { platform: string }) {
        const { platform } = environment;
        return platform;
      }
      { const process = {platform: "local"}; process["platform"]; }
    `;
    expect(inspectSource("src/runtime/harness.ts", source)).toEqual([]);
    for (const access of [
      "os.type()",
      "environment.platform",
      "process.platform",
    ]) {
      expect(
        inspectSource("src/runtime/harness.ts", source + access),
      ).toContainEqual(expect.stringContaining("Operating system selection"));
    }
  });

  it("tracks TypeScript import assignments for platform checks", () => {
    const source = `
      import os = require("node:os");
      import env = require("process");
      os.tmpdir();
      env.cwd();
      function read(os: {platform: string}) { return os.platform; }
    `;
    expect(inspectSource("src/runtime/harness.ts", source)).toEqual([]);
    for (const access of ["os.platform()", "os.type()", "env.platform"]) {
      expect(
        inspectSource("src/runtime/harness.ts", source + access),
      ).toContainEqual(expect.stringContaining("Operating system selection"));
      expect(inspectSource("src/runtime/platform.ts", source + access)).toEqual(
        [],
      );
    }
  });

  it("tracks platform access through erased expressions and object rest aliases", () => {
    for (const source of [
      "import os from 'os'; os!.type();",
      "import os from 'node:os'; (os as typeof os).type();",
      "(<NodeJS.Process>process).platform;",
      "(process as NodeJS.Process)['platform' as const];",
      "import os from 'os'; const { ['type' as const]: kind } = os!;",
      "const os = await import('os') satisfies typeof import('os'); os.type();",
      "const { ...os } = await import('node:os'); os.type();",
      "const { env, ...runtime } = await import('node:process'); runtime.platform;",
      "import * as raw from 'os'; const {homedir, ...os} = raw; os.type();",
      "export {}; const { default: { ...os } } = await (import('os')!); const { type } = os;",
      "const { ...runtime } = process; const alias = runtime!; alias.platform;",
    ]) {
      expect(inspectSource("src/runtime/harness.ts", source), source).toEqual([
        expect.stringContaining("Operating system selection"),
      ]);
      expect(inspectSource("src/runtime/platform.ts", source)).toEqual([]);
      expect(inspectSource("src/runtime/commands.ts", source)).toEqual([]);
    }
    expect(
      inspectSource(
        "src/runtime/harness.ts",
        `
      const { ...type } = await import("os");
      type!.tmpdir();
      const { ...local } = { type: () => 1 };
      local!.type();
      function read(type: {platform: string}) { return type!.platform; }
    `,
      ),
    ).toEqual([]);
    // The original destructuring selects type. The rest object no longer has it.
    expect(
      inspectSource(
        "src/runtime/harness.ts",
        "import os from 'os'; const { type: kind, ...rest } = os; rest.type;",
      ),
    ).toHaveLength(1);
  });

  it("keeps the default export intact when a named property leaves the rest object", () => {
    const source = [
      "const { type, ...rest } = await import('node:os');",
      "rest.type;",
      "rest.default.type();",
      "const { default: system } = rest; system.type();",
      "const { default: { type: host } } = rest;",
      "rest.default.tmpdir();",
    ].join("\n");
    expect(inspectSource("src/runtime/harness.ts", source)).toEqual(
      [1, 3, 4, 5].map((line) =>
        expect.stringContaining(`:${line}: Operating system selection`),
      ),
    );
    expect(inspectSource("src/runtime/platform.ts", source)).toEqual([]);
    expect(inspectSource("src/runtime/commands.ts", source)).toEqual([]);
  });

  it("drops only the default reference when destructuring it out of a namespace", () => {
    const source = [
      "import * as os from 'node:os';",
      "const { default: system, ...rest } = os;",
      "(rest as Record<string, any>).default?.type();",
      "const { default: { type: host } } = rest;",
      "system.tmpdir();",
      "rest.type();",
      "system.type();",
    ].join("\n");
    expect(inspectSource("src/runtime/harness.ts", source)).toEqual(
      [6, 7].map((line) =>
        expect.stringContaining(`:${line}: Operating system selection`),
      ),
    );
  });

  it("checks OS selection through awaited imports inside providers", () => {
    for (const source of [
      "const { platform: host } = await import('node:os'); host();",
      "const env = await import('node:process'); env.platform;",
      "const os = await import('os'); const { type } = os;",
      "(await import('process'))['platform'];",
      "const { default: system } = await import('node:os'); system.platform();",
      "const { default: proc } = await import('node:process'); proc.platform;",
      "(await import('os')).default.type();",
      "const env = await import('process'); env['default'].platform;",
      "const system = (await import('os')).default; system['platform']();",
      "const { default: { platform } } = await import('node:os'); platform();",
      "const { default: { platform: host } } = await import('node:process'); host;",
      "const os = await import('os'); const { default: { type: kind } } = os;",
      "const { ['default']: { ['platform']: host } } = await import('process');",
    ]) {
      expect(inspectSource("src/runtime/harness.ts", source)).toContainEqual(
        expect.stringContaining("Operating system selection"),
      );
      expect(inspectSource("src/runtime/platform.ts", source)).toEqual([]);
      expect(inspectSource("src/runtime/commands.ts", source)).toEqual([]);
    }
    expect(
      inspectSource(
        "src/runtime/harness.ts",
        `
      async function run() {
        const system = await import('node:os');
        const { tmpdir } = await import('os');
        const { default: env } = await import('node:process');
        const { default: { tmpdir: temp } } = await import('node:os');
        const { default: { platform } } = localOptions;
        function describe(system: { type: string }) { return system.type; }
        function read(env: { platform: string }) { return env.platform; }
        return [system.homedir(), system.default.tmpdir(), tmpdir(), env.cwd(), temp(), platform];
      }
    `,
      ),
    ).toEqual([]);
  });
});
