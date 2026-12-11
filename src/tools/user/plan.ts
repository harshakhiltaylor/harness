import { z } from "zod";
import type { Choose } from "../../agent/types.ts";
import type { Mode } from "../../config/settings.ts";
import { type Tool, tool } from "../tool.ts";

export function planTool(choose: Choose, mode: { get(): Mode; set(mode: Mode): void }): Tool {
  return tool({
    name: "Plan",
    description: "In plan mode, submit your finished plan for approval. Say what you will change, file by file, and how you will check it.",
    schema: z.strictObject({ plan: z.string().min(1) }),
    action: () => ({ kind: "internal" }),
    preview: () => "ready for review",
    run: async (i, _ws, signal) => {
      if (mode.get() !== "plan") throw new Error("plan mode is off; go ahead with the work");
      const options = ["Approve, and ask before each edit", "Approve, and accept edits", "Keep planning"];
      const answer = await choose({ question: "Approve this plan?", detail: i.plan, options }, signal);
      if (answer === null) return "Nobody is here to approve the plan. Give it as your final answer.";
      if (answer !== options[0] && answer !== options[1]) {
        return answer === options[2] ? "Not approved yet. Ask what to change." : `Not approved. The user said: ${answer}`;
      }
      mode.set(answer === options[1] ? "acceptEdits" : "default");
      return `Approved. Permission mode is now ${mode.get()}. Carry out the plan.`;
    },
  });
}
