import { z } from "zod";
import { describeTask, type Schedule } from "../../agent/schedule.ts";
import { type Tool, tool } from "../tool.ts";

export function scheduleTool(schedule: Schedule): Tool {
  return tool({
    name: "Schedule",
    description:
      "Have a prompt sent to you later, once or again and again, while this session stays open. " +
      "Use it to check on something that takes a while.",
    schema: z.strictObject({
      action: z.enum(["add", "list", "cancel"]),
      prompt: z.string().optional(),
      minutes: z.number().int().min(1).optional(),
      repeat: z.boolean().optional(),
      id: z.number().int().optional().describe("For cancel"),
    }),
    action: (i) => (i.action === "add" ? { kind: "confirm", reason: "will run by itself later" } : { kind: "internal" }),
    preview: (i) => (i.action === "add" ? `${i.repeat ? "every" : "in"} ${i.minutes} min: ${i.prompt}` : `${i.action} ${i.id ?? ""}`),
    run: async (i) => {
      if (i.action === "list") return schedule.list().map((t) => describeTask(t)).join("\n") || "Nothing is scheduled.";
      if (i.action === "cancel") return schedule.cancel(i.id ?? 0) ? "Cancelled." : "There is no such task.";
      if (!i.prompt || !i.minutes) throw new Error("prompt and minutes are needed");
      return `Scheduled as ${schedule.add(i.prompt, i.minutes, i.repeat ?? false).id}.`;
    },
  });
}
