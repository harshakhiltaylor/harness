import { z } from "zod";
import type { AgentKind } from "../../extensions/skills.ts";
import { type Tool, tool } from "../tool.ts";

export interface SubagentTask {
  type: string;
  description: string;
  prompt: string;
  worktree?: boolean | undefined;
  continue?: number | undefined;
  background?: boolean | undefined;
  schema?: Record<string, unknown> | undefined;
}

export function subagentTool(types: Map<string, AgentKind>, start: (task: SubagentTask, signal: AbortSignal) => Promise<string>): Tool {
  const kinds = [...types.values()];
  return tool({
    name: "Agent",
    description:
      "Hand a self-contained task to a subagent, which works in its own context and returns a report. " +
      "It can't see this conversation, so put everything it needs in the prompt. " +
      "For independent tasks, start several in one reply and they run side by side. Types:\n" +
      kinds.map((k) => `- ${k.name}: ${k.description}`).join("\n"),
    schema: z.strictObject({
      type: z.enum(kinds.map((k) => k.name) as [string, ...string[]]),
      description: z.string().describe("The task in a few words, for the user"),
      prompt: z.string().min(1),
      worktree: z.boolean().optional().describe("Work on a separate copy of the last commit and put the changes on a new branch"),
      continue: z.number().int().optional().describe("Number of an earlier subagent to go on with, instead of starting a new one"),
      background: z.boolean().optional().describe("Go on with other work meanwhile. The report comes to you when it's done"),
      schema: z.record(z.string(), z.unknown()).optional().describe("A JSON Schema for an object, to get the report as JSON"),
    }),
    action: () => ({ kind: "internal" }), // its own tool calls are checked one by one
    preview: (i) => `${i.type}: ${i.description}${i.worktree ? " (in a separate copy)" : ""}${i.background ? " (in the background)" : ""}`,
    run: (i, _ws, signal) => start(i, signal),
  });
}
