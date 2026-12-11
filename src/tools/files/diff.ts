// Shows changes to files the way a person reads them.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const MAX_LINES = 400;

export function unifiedDiff(before: Buffer | string, after: Buffer | string, labels: [string, string]): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "harness-diff-"));
  try {
    const [a, b] = [path.join(dir, "a"), path.join(dir, "b")];
    fs.writeFileSync(a, before);
    fs.writeFileSync(b, after);
    return spawnSync("/usr/bin/diff", ["-u", "-L", labels[0], "-L", labels[1], a, b], { encoding: "utf8", maxBuffer: 50_000_000 }).stdout;
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
}

/** A change as numbered lines: "12 - old", "12 + new", and "13   same" for the lines around it. */
export function showChange(before: string, after: string): string {
  const lines = unifiedDiff(before, after, ["a", "b"]).split("\n").slice(2);
  const size = String(Math.max(before.split("\n").length, after.split("\n").length)).length;
  const out: string[] = [];
  let [a, b] = [0, 0];
  for (const line of lines) {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(line);
    if (hunk) {
      if (out.length) out.push(`${" ".repeat(size)} …`);
      [a, b] = [Number(hunk[1]), Number(hunk[2])];
      continue;
    }
    const text = line.slice(1);
    if (line[0] === "-") out.push(`${String(a++).padStart(size)} - ${text}`);
    else if (line[0] === "+") out.push(`${String(b++).padStart(size)} + ${text}`);
    else if (line[0] === "\\") out.push(`${" ".repeat(size)}   (${text.trim()})`);
    else if (line[0] === " ") {
      out.push(`${String(b++).padStart(size)}   ${text}`);
      a++;
    }
  }
  const more = out.length - MAX_LINES;
  return out.slice(0, MAX_LINES).join("\n") + (more > 0 ? `\n(${more} more lines not shown)` : "");
}
