// With many MCP tools, the model searches for the one it needs instead of being told about all of them.
import { z } from "zod";
import { type Tool, tool, toolSpec } from "../tool.ts";

export function onDemandTools(all: Tool[]): Tool[] {
  const servers = [...new Set(all.map((t) => t.name.split("__")[1] ?? t.name))];
  return [
    tool({
      name: "FindTools",
      description: `Search ${all.length} more tools from these MCP servers: ${servers.join(", ")}. Returns how to call the best matches with UseTool.`,
      schema: z.strictObject({ query: z.string().min(1).describe("Words from the tool's name or purpose") }),
      action: () => ({ kind: "internal" }),
      preview: (i) => i.query,
      run: async (i) => {
        const words = i.query.toLowerCase().split(/\W+/).filter(Boolean);
        const score = (t: Tool) => words.reduce((n, w) => n + (t.name.toLowerCase().includes(w) ? 3 : 0) + (t.description.toLowerCase().includes(w) ? 1 : 0), 0);
        const found = all.map((t) => ({ t, n: score(t) })).filter((x) => x.n > 0).sort((a, b) => b.n - a.n).slice(0, 5);
        return found.map(({ t }) => `${t.name}\n${t.description}\nInput: ${JSON.stringify(toolSpec(t).inputSchema)}`).join("\n\n") || "No tools match.";
      },
    }),
    tool({
      name: "UseTool",
      description: "Call a tool found with FindTools, by its full name.",
      schema: z.strictObject({ name: z.string(), input: z.record(z.string(), z.unknown()) }),
      action: () => ({ kind: "internal" }), // never runs itself: runTool puts the real tool in its place
      preview: (i) => i.name,
      run: async () => "",
    }),
  ];
}
