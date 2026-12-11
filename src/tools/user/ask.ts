import { z } from "zod";
import type { Choose } from "../../agent/types.ts";
import { type Tool, tool } from "../tool.ts";

export function askTool(choose: Choose): Tool {
  return tool({
    name: "AskUser",
    description:
      "Ask the user a question when their answer changes what you do next and you can't find it yourself. " +
      "Offer two to four options; they can also type their own answer.",
    schema: z.strictObject({ question: z.string().min(1), options: z.array(z.string()).min(2).max(4) }),
    action: () => ({ kind: "internal" }),
    preview: (i) => i.question,
    run: async (i, _ws, signal) => {
      const answer = await choose({ question: i.question, options: i.options }, signal);
      return answer === null ? "Nobody answered. Use your best judgment and say what you assumed." : `The user answered: ${answer}`;
    },
  });
}
