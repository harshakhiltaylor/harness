// What was typed in this project before, for the up arrow and Ctrl+R.
import fs from "node:fs";
import path from "node:path";

export function loadHistory(file: string | null): string[] {
  if (!file || !fs.existsSync(file)) return [];
  return fs.readFileSync(file, "utf8").split("\n").filter(Boolean).slice(-500).flatMap((l) => {
    try {
      return [String(JSON.parse(l))];
    } catch {
      return [];
    }
  });
}

export function saveHistory(file: string | null, line: string) {
  if (!file) return;
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.appendFileSync(file, JSON.stringify(line) + "\n", { mode: 0o600 });
}
