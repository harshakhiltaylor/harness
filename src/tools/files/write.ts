import { z } from "zod";
import { prefixLines, tool } from "../tool.ts";

export const WRITE = tool({
  name: "Write",
  description: "Create a file, or replace the whole content of one you have already read. Prefer Edit for small changes.",
  schema: z.strictObject({ path: z.string(), content: z.string() }),
  action: (i) => ({ kind: "write", path: i.path }),
  preview: (i, ws) => `${i.path}\n${ws?.previewChange(i.path, () => i.content) ?? prefixLines("+", i.content)}`,
  async run(i, ws) {
    const file = ws.resolve(i.path, true);
    const before = ws.currentVersion(file);
    ws.save(file, i.content, before);
    return `${before ? "Replaced" : "Created"} ${i.path}.`;
  },
});
