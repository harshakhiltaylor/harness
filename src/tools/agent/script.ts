import { z } from "zod";
import { type Tool, tool } from "../tool.ts";

/** Lets the model write a program that calls its tools, so that only the result takes up room in the conversation. */
export function scriptTool(run: (code: string, id: object, signal: AbortSignal) => Promise<string>): Tool {
  return {
    ...tool({
      name: "Script",
      description:
        "Run JavaScript that calls your other tools, and get back only what it returns. Use it when you'd otherwise make many calls or " +
        "read a lot to find a little: search, filter, count, or compare many files in one step. The code is the body of an async function:\n" +
        '- await tools.Grep({ pattern: "TODO" }) calls any of your tools with its normal input and gives its text. Read gives the text without line numbers. A refused or failed call throws.\n' +
        "- await parallel(items, async (item) => ...) does several at once.\n" +
        '- await agent("task", { type: "explore", schema }) starts a subagent. With a JSON Schema for an object, it gives an object.\n' +
        "- return a value, or log(...) as you go. Return only what you need.\n" +
        "It has no file system, network or modules of its own. Its tool calls are checked like yours.",
      schema: z.strictObject({ code: z.string().min(1).max(50_000) }),
      action: () => ({ kind: "internal" }), // everything it does goes through a tool, which is checked by itself
      preview: (i) => i.code.trim(),
      run: (i, _ws, signal) => run(i.code, i, signal),
    }),
    mainOnly: true,
  };
}

/** What a script gets from Read: the text itself, so it can be searched or compared. */
export const withoutLineNumbers = (text: string) =>
  text.replace(/\n\[\d+ more lines; continue with offset \d+\]$/, "").replace(/^\d+\t/gm, "");
