// With many tools, or a small model, the model searches for the one it needs instead of being told about all of them.
import { z } from "zod";
import { type Tool, tool, toolSpec } from "../tool.ts";

/** The first sentence, which says what a tool is for. */
const gist = (text: string) => text.split(/(?<=[.!?])\s/)[0]!.slice(0, 160);

export function onDemandTools(all: Tool[]): Tool[] {
  const own = all.filter((t) => !t.name.startsWith("mcp__"));
  const servers = [...new Set(all.filter((t) => t.name.startsWith("mcp__")).map((t) => t.name.split("__")[1]!))];
  const listed = [
    ...(own.length ? [`These, by name:\n${own.map((t) => `- ${t.name}: ${gist(t.description)}`).join("\n")}`] : []),
    ...(servers.length ? [`${all.length - own.length} tools from these MCP servers: ${servers.join(", ")}.`] : []),
  ];
  return [
    tool({
      name: "FindTools",
      description: `Look up more tools, to see how to call them with UseTool. ${listed.join("\n")}`,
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
