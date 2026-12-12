import { z } from "zod";

// Named tools take precedence. Only a nonempty, wildcard-only list grants all tools.
export function namedTableauTools(tools: string[]) {
  return tools.filter((tool) => tool !== "*" && tool !== "tableau.*");
}

export const tableauProcessSettings = z
  .object({
    mcpCommand: z.string().min(1).max(2000).default("npx"),
    mcpArgs: z
      .array(z.string().max(2000))
      .max(100)
      .refine(
        (args) =>
          !args.some((arg) =>
            /(?:api[-_]?key|password|pat[-_]?value|authorization|secret|token)[=:]/i.test(
              arg,
            ),
          ),
        "MCP arguments cannot contain credentials.",
      )
      .default(["-y", "@tableau/mcp-server@4.13.3"]),
  })
  .strict();
