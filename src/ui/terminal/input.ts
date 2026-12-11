// Lays out the text box, and folds long pasted text.
import type { Theme } from "../theme.ts";
import type { Editor } from "./editor.ts";
import { graphemes, width } from "./layout.ts";
import { clean } from "./messages.ts";
import type { Cursor } from "./screen.ts";

export function inputRows(theme: Theme, editor: Editor, columns: number, most: number, prompt: string, placeholder = ""): { rows: string[]; cursor: Cursor } {
  const rows: string[] = [];
  const cursor = { row: 0, column: 0 };
  const start = width(prompt);
  const size = columns - start - 1;
  const styled = theme.paint(editor.text.startsWith("!") ? "error" : "bold", prompt);
  if (!editor.text) return { rows: [styled + theme.paint("dim", placeholder)], cursor: { row: 0, column: start } };
  let offset = 0;
  for (const line of editor.text.split("\n")) {
    // Wrapped by plain character count so the cursor is easy to place.
    const pieces: string[] = [];
    for (const g of graphemes(line)) {
      const last = pieces.at(-1);
      if (last === undefined || width(clean(last + g)) > size) pieces.push(g);
      else pieces[pieces.length - 1] = last + g;
    }
    if (!pieces.length) pieces.push("");
    let from = offset;
    for (const [i, piece] of pieces.entries()) {
      const to = from + piece.length;
      if (editor.cursor >= from && (editor.cursor < to || (i === pieces.length - 1 && editor.cursor === to))) {
        Object.assign(cursor, { row: rows.length, column: start + width(clean(editor.text.slice(from, editor.cursor))) });
      }
      rows.push((rows.length ? " ".repeat(start) : styled) + clean(piece));
      from = to;
    }
    offset += line.length + 1;
  }
  // A long text shows the part around the cursor.
  const first = Math.max(0, Math.min(cursor.row - most + 1, rows.length - most));
  return { rows: rows.slice(first, first + most), cursor: { ...cursor, row: cursor.row - first } };
}

/** Keeps long pasted text out of the box, and puts it back when the prompt is sent. */
export class Pastes {
  private texts: string[] = [];

  fold(text: string): string {
    const lines = text.split("\n").length;
    if (lines <= 10 && text.length <= 1000) return text;
    this.texts.push(text);
    return `[Pasted text #${this.texts.length} +${lines} lines]`;
  }

  unfold = (text: string) => text.replace(/\[Pasted text #(\d+) \+\d+ lines\]/g, (whole, n) => this.texts[Number(n) - 1] ?? whole);
}
