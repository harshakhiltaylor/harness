import { z } from "zod";
import type { Todo } from "../../agent/types.ts";
import { type Tool, tool } from "../tool.ts";

export function todoTool(show: (items: Todo[]) => void): Tool {
  return tool({
    name: "Todo",
    description:
      "Show the user your plan for work with three or more steps. Send the whole list each time, " +
      "and update it as you start and finish steps. Keep one step in progress at a time.",
    schema: z.strictObject({
      items: z.array(z.strictObject({ text: z.string(), status: z.enum(["pending", "in_progress", "done"]) })).max(30),
    }),
    action: () => ({ kind: "internal" }),
    preview: (i) => `${i.items.filter((t) => t.status === "done").length} of ${i.items.length} done`,
    run: async (i) => {
      show(i.items);
      return "Shown to the user.";
    },
  });
}
