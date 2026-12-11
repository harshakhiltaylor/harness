import { z } from "zod";
import { type Tool, tool } from "../tool.ts";

/** Lets the model ask another one, which can look at the project but not change it. */
export const consultTool = (advisor: string, ask: (question: string, id: object, signal: AbortSignal) => Promise<string>): Tool => ({
  ...tool({
    name: "Consult",
    description:
      `Ask another model (${advisor}) for a second opinion: on a design before you build it, a bug you can't explain, or a risky change you made. ` +
      "It can read the project but doesn't see this conversation, so say what you know, what you tried, and which files matter. You decide what to make of its answer.",
    schema: z.strictObject({ question: z.string().min(1).max(20_000) }),
    action: () => ({ kind: "internal" }), // it only reads, and its own calls are checked
    preview: (i) => i.question,
    run: (i, _ws, signal) => ask(i.question, i, signal),
  }),
  mainOnly: true,
});
