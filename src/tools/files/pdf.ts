// Reads the text of a PDF with the reader built into macOS. A PDF can be made to attack its reader, so that runs in the sandbox.
import { runSandboxed } from "../../safety/sandbox.ts";

const MAX_PAGES = 20;

const SCRIPT = `function run([file, first, last]) {
  ObjC.import("Quartz");
  const pdf = $.PDFDocument.alloc.initWithURL($.NSURL.fileURLWithPath(file));
  if (pdf.isNil()) return JSON.stringify({ error: "this isn't a PDF that can be read" });
  if (pdf.isLocked) return JSON.stringify({ error: "this PDF needs a password" });
  const count = Number(pdf.pageCount), pages = [];
  for (let n = Number(first); n <= Math.min(Number(last), count); n++) pages.push(ObjC.unwrap(pdf.pageAtIndex(n - 1).string) || "");
  return JSON.stringify({ count, pages });
}`;

export const isPdf = (content: Buffer) => content.subarray(0, 1024).includes("%PDF-");

/** @param pages such as "3" or "2-8" */
export async function pdfText(file: string, pages: string | undefined, root: string, signal: AbortSignal): Promise<string> {
  const range = /^(\d{1,6})(?:-(\d{1,6}))?$/.exec(pages ?? `1-${MAX_PAGES}`);
  const first = Number(range?.[1]);
  const last = Number(range?.[2] ?? range?.[1]);
  if (!range || first < 1 || last < first) throw new Error('pages look like "3" or "2-8"');
  if (last - first >= MAX_PAGES) throw new Error(`read at most ${MAX_PAGES} pages at a time`);
  const r = await runSandboxed(["/usr/bin/osascript", "-l", "JavaScript", "-e", SCRIPT, file, String(first), String(last)], { root, timeoutMs: 60_000, signal });
  // The system's own complaints about a damaged file come before the answer.
  const answer = r.output.split("\n").findLast((l) => l.startsWith("{"));
  if (!answer) throw new Error(r.timedOut ? "reading this PDF took too long" : "couldn't read this PDF");
  const { error, count, pages: texts } = JSON.parse(answer) as { error?: string; count: number; pages: string[] };
  if (error) throw new Error(error);
  if (first > count) throw new Error(`this PDF has ${count} pages`);
  if (texts.every((t) => !t.trim())) return `[These pages hold no text, only pictures. The PDF has ${count} pages.]`;
  const left = count - first - texts.length + 1;
  return texts.map((t, i) => `[page ${first + i} of ${count}]\n${t.trim()}`).join("\n\n") + (left > 0 ? `\n\n[${left} more pages; continue with pages "${first + texts.length}-${Math.min(count, first + texts.length + MAX_PAGES - 1)}"]` : "");
}
