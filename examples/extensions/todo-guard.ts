// An extension with one of each: a tool, a command, and an event handler.
// Add it with: /extensions add examples/extensions/todo-guard.ts

interface Harness {
  tool(t: { name: string; description: string; input: object; run(input: any, use: Use): unknown }): void;
  command(name: string, about: string, run: (args: string, use: Use) => unknown): void;
  on(event: string, run: (details: any) => unknown): void;
}
interface Use {
  tools: Record<string, (input: object) => Promise<string>>;
}

const find = async (tools: Use["tools"]) => (await tools.Grep!({ pattern: "TODO|FIXME" })).split("\n").filter((l) => /:\d+:/.test(l));

export default function (harness: Harness) {
  harness.tool({
    name: "count_todos",
    description: "Count the TODO and FIXME comments in each file of the project.",
    input: { type: "object", properties: {} },
    async run(_input, { tools }) {
      const counts: Record<string, number> = {};
      for (const line of await find(tools)) counts[line.split(":")[0]!] = (counts[line.split(":")[0]!] ?? 0) + 1;
      return counts;
    },
  });

  harness.command("todos", "have the model work on one TODO", async (_args, { tools }) => {
    const lines = await find(tools);
    return lines.length ? { prompt: `Pick the most useful of these and do it:\n${lines.slice(0, 20).join("\n")}` } : "No TODOs. Nice.";
  });

  harness.on("preToolUse", ({ tool, input }) => {
    if (tool === "Write" && /\bTODO\b/.test(input.content)) return "Finish the work instead of leaving a TODO in a new file.";
  });
}
