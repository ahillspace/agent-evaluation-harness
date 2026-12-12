import { z } from "zod";
import { environmentCredential } from "./public-settings.js";

/**
 * Documented, non-secret Claude Code environment toggles an agent may set.
 * Everything else stays under harness control so isolation, authentication,
 * and provider selection cannot be overridden from public agent settings.
 */
export const CLAUDE_ENVIRONMENT = {
  ENABLE_TOOL_SEARCH: {
    description:
      "Controls MCP tool search. false loads every tool upfront; true defers tools; auto or auto:N defers once tool definitions reach 10% or N% of the context window. false or unset keeps selected MCP tools upfront. true, auto, and auto:N enable ToolSearch alongside restricted MCP result and resource readers. Disabling experimental betas keeps tool search off.",
    values: "true, false, auto, or auto:N with N from 0 to 100",
    pattern: /^(?:true|false|auto|auto:(?:100|[1-9]?\d))$/,
  },
  DISABLE_PROMPT_CACHING: {
    description: "Disables prompt caching for all models.",
    values: "1",
    pattern: /^1$/,
  },
  CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: {
    description:
      "Strips pre-release API headers and fields, for gateways that reject them. This also keeps tool search off.",
    values: "1",
    pattern: /^1$/,
  },
} as const;

const supported = Object.keys(CLAUDE_ENVIRONMENT);
const harnessNames = new Set([
  "PATH",
  "PATHEXT",
  "HOME",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
  "TEMP",
  "TMP",
  "TMPDIR",
  "SYSTEMROOT",
  "WINDIR",
  "COMSPEC",
  "SHELL",
  "LANG",
  "LC_ALL",
  "CLAUDE_CONFIG_DIR",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
]);
const harnessPrefixes = [
  "ANTHROPIC_",
  "AWS_",
  "CLAUDE_CODE_USE_",
  "CLAUDE_CODE_SKIP_",
  "AEH_",
  "NODE_",
  "XDG_",
  "LD_",
  "DYLD_",
];

function nameProblem(name: string): string | undefined {
  if (Object.hasOwn(CLAUDE_ENVIRONMENT, name)) return undefined;
  if (environmentCredential.test(name))
    return `${name} looks like a credential. Keep credentials in Settings connections, not agent settings.`;
  const upper = name.toUpperCase();
  if (
    harnessNames.has(upper) ||
    harnessPrefixes.some((prefix) => upper.startsWith(prefix))
  )
    return `${name} is controlled by the harness and cannot be set in agent settings.`;
  return `${name} is not a supported Claude Code environment setting. Use ${supported.slice(0, -1).join(", ")}, or ${supported.at(-1)}.`;
}

export const claudeEnvironmentSchema = z
  .record(z.string())
  .superRefine((environment, context) => {
    for (const [name, value] of Object.entries(environment)) {
      const problem = nameProblem(name);
      if (problem) {
        context.addIssue({ code: "custom", path: [name], message: problem });
        continue;
      }
      const setting =
        CLAUDE_ENVIRONMENT[name as keyof typeof CLAUDE_ENVIRONMENT];
      if (!setting.pattern.test(value))
        context.addIssue({
          code: "custom",
          path: [name],
          message: `${name} must be ${setting.values}.`,
        });
    }
  });
