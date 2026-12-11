import path from "node:path";
import { z } from "zod";
import { clip } from "../../safety/text.ts";
import { prefixLines, tool } from "../tool.ts";

/** Helps after a failed edit: finds lines that match apart from spacing or copied line numbers. */
function closest(text: string, wanted: string): string {
  const plain = (line: string) => line.replace(/^\s*\d+\t/, "").trim();
  const target = wanted.split("\n").map(plain).filter(Boolean);
  const lines = text.split("\n");
  for (let at = 0; target.length && at < lines.length; at++) {
    if (lines[at]!.trim() !== target[0]) continue;
    let end = at;
    let matched = 0;
    for (; end < lines.length && matched < target.length; end++) {
      if (!lines[end]!.trim()) continue;
      if (lines[end]!.trim() !== target[matched]) break;
      matched++;
    }
    if (matched === target.length) {
      return ` Lines ${at + 1}-${end} differ only in spacing or copied line numbers. The exact text is:\n${clip(lines.slice(at, end).join("\n"), 4000)}`;
    }
  }
  return " Read the file again and copy the text exactly.";
}

export const EDIT = tool({
  name: "Edit",
  description:
    "Replace exact text in a file you have already read. old_text must match the file exactly and appear once, " +
    "unless replace_all is true.",
  schema: z.strictObject({
    path: z.string(),
    old_text: z.string().min(1),
    new_text: z.string(),
    replace_all: z.boolean().optional(),
  }),
  action: (i) => ({ kind: "write", path: i.path }),
  preview(i, ws) {
    const replace = (text: string) => (i.replace_all ? text.split(i.old_text).join(i.new_text) : text.replace(i.old_text, () => i.new_text));
    const change = ws?.previewChange(i.path, replace) ?? `${prefixLines("-", i.old_text)}\n${prefixLines("+", i.new_text)}`;
    return `${i.path}${i.replace_all ? " (every match)" : ""}\n${change}`;
  },
  async run(i, ws) {
    const file = ws.resolve(i.path, true);
    const before = ws.currentVersion(file);
    if (!before) throw new Error("the file doesn't exist; use Write to create it");
    if (path.extname(file) === ".ipynb") throw new Error("use NotebookEdit for notebooks");
    const text = before.toString("utf8");
    if (!Buffer.from(text).equals(before)) throw new Error("the file isn't UTF-8 text, so editing would damage it");
    const parts = text.split(i.old_text);
    const count = parts.length - 1;
    if (count === 0) throw new Error(`old_text was not found in the file.${closest(text, i.old_text)}`);
    if (count > 1 && !i.replace_all) throw new Error(`old_text appears ${count} times; include more context`);
    ws.save(file, parts.join(i.new_text), before);
    return `Edited ${i.path} (${count} replacement${count > 1 ? "s" : ""}).`;
  },
});
