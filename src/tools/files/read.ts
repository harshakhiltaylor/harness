import path from "node:path";
import { z } from "zod";
import { clip } from "../../safety/text.ts";
import { tool } from "../tool.ts";
import { isPdf, pdfText } from "./pdf.ts";
import { showNotebook } from "./notebook.ts";

export const READ = tool({
  name: "Read",
  description:
    "Read a text file, notebook or PDF. Returns numbered lines; the number and tab are not part of the file. " +
    "Reads up to 2000 lines; use offset and limit for longer files. Files holding credentials are refused.",
  schema: z.strictObject({
    path: z.string().describe("Path relative to the project folder, or absolute"),
    offset: z.number().int().min(1).optional().describe("First line to read, starting at 1"),
    limit: z.number().int().min(1).max(2000).optional(),
    pages: z.string().optional().describe('For a PDF: the pages to read, such as "3" or "2-8"; at most 20 at a time'),
  }),
  action: (i) => ({ kind: "read", path: i.path }),
  preview: (i) => (i.pages ? `${i.path} pages ${i.pages}` : i.path),
  async run(i, ws, signal) {
    const file = ws.resolve(i.path);
    const content = ws.load(file);
    if (path.extname(file) === ".ipynb") {
      ws.markSeen(file, content);
      return clip(showNotebook(content.toString("utf8")), 100_000);
    }
    if (isPdf(content)) return clip(await pdfText(file, i.pages, ws.root, signal), 100_000);
    if (content.subarray(0, 8000).includes(0)) throw new Error("this is a binary file. The user can attach an image with @path");
    const lines = content.toString("utf8").split("\n");
    const first = (i.offset ?? 1) - 1;
    const limit = i.limit ?? 2000;
    const body = lines.slice(first, first + limit).map((l, n) => `${first + n + 1}\t${l}`).join("\n");
    ws.markSeen(file, content);
    const left = lines.length - first - limit;
    return clip(body, 100_000) + (left > 0 ? `\n[${left} more lines; continue with offset ${first + limit + 1}]` : "");
  },
});
