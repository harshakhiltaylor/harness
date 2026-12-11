// What every tool has to provide.
import { z } from "zod";
import type { ToolSpec } from "../models/model.ts";
import type { Action } from "../safety/permissions.ts";
import type { Workspace } from "./files/workspace.ts";

/** The most characters of output from a search or command. */
export const MAX_OUTPUT = 30_000;

export interface Tool {
  name: string;
  description: string;
  schema: z.ZodType;
  /** Not for subagents: it acts with the main agent's permissions. */
  mainOnly?: boolean;
  /** For tools from MCP servers, which describe their own input. */
  jsonSchema?: Record<string, unknown>;
  /** What the permission check should look at. */
  action(input: any): Action | Action[];
  /** Shown to the user. Must not leave anything out without saying so. */
  preview(input: any, ws?: Workspace): string;
  run(input: any, ws: Workspace, signal: AbortSignal): Promise<string>;
}

// Ties each tool's input type to its schema, then stores them all as plain Tools.
export function tool<S extends z.ZodType>(t: {
  name: string;
  description: string;
  schema: S;
  action(input: z.infer<S>): Action | Action[];
  preview(input: z.infer<S>, ws?: Workspace): string;
  run(input: z.infer<S>, ws: Workspace, signal: AbortSignal): Promise<string>;
}): Tool {
  return t;
}

/** Marks each line of a preview, and says so if some are left out. */
export const prefixLines = (mark: string, text: string, max = 80) => {
  const lines = text.split("\n");
  const shown = lines.slice(0, max).map((l) => `${mark} ${l}`);
  if (lines.length > max) shown.push(`  (${lines.length - max} more lines not shown)`);
  return shown.join("\n");
};

/** How a tool is described to the model. */
export const toolSpec = (t: Tool): ToolSpec => ({
  name: t.name,
  description: t.description,
  inputSchema: t.jsonSchema ?? (z.toJSONSchema(t.schema) as Record<string, unknown>),
  checked: !t.jsonSchema,
});
