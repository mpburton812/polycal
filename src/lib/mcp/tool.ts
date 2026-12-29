import { z } from "zod";

import type { McpPrincipal } from "@/lib/mcp/oauth";

/** An expected failure whose message is safe to show the MCP client. */
export class ToolError extends Error {}

export interface McpTool {
  name: string;
  title: string;
  description: string;
  write: boolean;
  readOnly: boolean;
  destructive: boolean;
  inputSchema: Record<string, unknown>;
  run: (args: unknown, principal: McpPrincipal) => Promise<unknown>;
}

/**
 * Declares one MCP tool. Arguments are validated with the same Zod schema that
 * is advertised to clients as JSON Schema.
 */
export function defineTool<S extends z.ZodObject>(spec: {
  name: string;
  title: string;
  description: string;
  input: S;
  write?: boolean;
  readOnly?: boolean;
  destructive?: boolean;
  handler: (args: z.output<S>, principal: McpPrincipal) => Promise<unknown>;
}): McpTool {
  const schema = z.toJSONSchema(spec.input, { io: "input", unrepresentable: "any" }) as Record<
    string,
    unknown
  >;
  delete schema.$schema;
  return {
    name: spec.name,
    title: spec.title,
    description: spec.description,
    write: spec.write ?? false,
    readOnly: spec.readOnly ?? !spec.write,
    destructive: spec.destructive ?? false,
    inputSchema: schema,
    run: async (args, principal) => {
      const parsed = spec.input.safeParse(args ?? {});
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        const path = issue?.path.join(".");
        throw new ToolError(`${path ? `${path}: ` : ""}${issue?.message ?? "Invalid input."}`);
      }
      return spec.handler(parsed.data, principal);
    },
  };
}

/** Identifier argument with a description. */
export function idArg(description: string) {
  return z.string().trim().min(1).max(128).describe(description);
}

export const proposalIdArg = idArg(
  "Proposal ID from list_schedule, list_my_drafts, create_draft, or the notification inbox.",
);

export const noInput = z.object({});
