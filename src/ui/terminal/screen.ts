// Draws finished text with a live area below it, either in the normal terminal, where finished text
// scrolls away as usual, or full screen, where it stays in a scrollable view.
import { hangOf, truncate, width, wrap } from "./layout.ts";

export interface Output {
  write(s: string): unknown;
  columns?: number;
  rows?: number;
}
export interface Cursor {
  row: number;
  column: number;
}

const MAX_LINES = 20_000;

export class Screen {
  readonly fullscreen: boolean;
  private out: Output;
  private live: string[] = [];
  private cursor: Cursor | null = null;
  /** Rows from the top of the live area to where the terminal's cursor was left. */
  private cursorRow = 0;
  private lines: string[] = []; // finished lines, kept only for full screen
  private back = 0; // rows scrolled up
  private closed = false;
  private held: string[] | null = null; // printed while something else has the terminal

  constructor(out: Output, fullscreen: boolean) {
    this.out = out;
    this.fullscreen = fullscreen;
    // Alternate screen and mouse wheel, or just bracketed paste.
    out.write(fullscreen ? "\x1b[?1049h\x1b[?1000h\x1b[?1006h\x1b[?2004h" : "\x1b[?2004h");
  }

  get columns() {
    return Math.max(20, this.out.columns ?? 80);
  }
  get rows() {
    return Math.max(6, this.out.rows ?? 24);
  }

  private wrap = (line: string) => wrap(line, this.columns, hangOf(line));

  /** Adds finished text above the live area. */
  print(text: string) {
    if (this.held) return void this.held.push(text);
    const lines = text.split("\n");
    if (this.fullscreen) {
      this.lines.push(...lines);
      if (this.lines.length > MAX_LINES) this.lines.splice(0, this.lines.length - MAX_LINES);
      // Someone reading further up stays where they are.
      if (this.back) this.back += lines.reduce((n, l) => n + this.wrap(l).length, 0);
      return this.draw();
    }
    this.draw(lines.map((l) => `${this.wrap(l).join("\r\n")}\r\n`).join(""));
  }

  /** Replaces the live area. `cursor` counts rows of `lines`. */
  show(lines: string[], cursor: Cursor | null) {
    const most = this.rows - 1;
    const cut = Math.max(0, lines.length - most); // the end matters most: that's where the input is
    this.live = lines.slice(cut).map((l) => truncate(l, this.columns));
    this.cursor = cursor && cursor.row >= cut ? { row: cursor.row - cut, column: Math.min(cursor.column, this.columns - 1) } : null;
    this.draw();
  }

  /** Positive scrolls back. Only full screen; otherwise the terminal does it. */
  scroll(rows: number) {
    this.back = Math.max(0, this.back + rows);
    this.draw();
  }

  get page() {
    return Math.max(1, this.rows - this.live.length - 2);
  }

  /** The finished rows on screen, and how far back there was nothing left. */
  private view(height: number): { body: string[]; unused: number } {
    const body: string[] = [];
    let skip = this.back;
    for (let i = this.lines.length - 1; i >= 0 && body.length < height; i--) {
      const rows = this.wrap(this.lines[i]!);
      while (rows.length && body.length < height) {
        const row = rows.pop()!;
        if (skip > 0) skip--;
        else body.unshift(row);
      }
    }
    return { body, unused: skip };
  }

  private draw(above = "") {
    if (this.closed || this.held) return;
    let s = "\x1b[?2026h\x1b[?25l"; // draw in one go, without the cursor jumping about
    let top: number;
    if (this.fullscreen) {
      const height = this.rows - this.live.length;
      let { body, unused } = this.view(height);
      if (this.back && body.length < height) {
        // Scrolled past the start: show the first page instead.
        this.back = Math.max(0, this.back - unused - (height - body.length));
        ({ body, unused } = this.view(height));
      }
      while (body.length < height) body.push("");
      const all = [...body, ...this.live];
      s += "\x1b[H" + all.map((l) => `${l}\x1b[K`).join("\r\n");
      top = height;
      if (this.cursor) s += `\x1b[${top + this.cursor.row + 1};${this.cursor.column + 1}H\x1b[?25h`;
    } else {
      s += this.toTop() + above + this.live.join("\r\n");
      const last = Math.max(0, this.live.length - 1);
      this.cursorRow = this.cursor ? this.cursor.row : last;
      if (last > this.cursorRow) s += `\x1b[${last - this.cursorRow}A`;
      s += `\r${this.cursor?.column ? `\x1b[${this.cursor.column}C` : ""}${this.cursor ? "\x1b[?25h" : ""}`;
    }
    this.out.write(`${s}\x1b[?2026l`);
  }

  /** Moves to the top of the live area and clears from there down. */
  private toTop() {
    return `${this.cursorRow ? `\x1b[${this.cursorRow}A` : ""}\r\x1b[J`;
  }

  /** After the window changed size; call show() next, since the old lines may no longer fit. Terminals rewrap what's on screen, so the live area may take more rows than before. */
  resized() {
    if (!this.fullscreen) {
      const rows = (lines: string[]) => lines.reduce((n, l) => n + Math.max(1, Math.ceil(width(l) / this.columns)), 0);
      const below = this.live.slice(this.cursorRow);
      // VS Code's terminal (xterm.js) also moves the cursor down for rows added below it.
      const drift = process.env.TERM_PROGRAM === "vscode" ? rows(below) - below.length : 0;
      this.cursorRow = rows(this.live.slice(0, this.cursorRow)) + drift;
    }
  }

  /** Hands the terminal to something else, such as an editor. What's printed meanwhile appears afterwards. */
  pause() {
    this.held ??= [];
    this.out.write(this.fullscreen ? "\x1b[?2004l\x1b[?1000l\x1b[?1006l\x1b[?1049l\x1b[?25h" : `${this.toTop()}\x1b[?2004l\x1b[?25h`);
    this.cursorRow = 0;
  }
  resume() {
    this.out.write(this.fullscreen ? "\x1b[?1049h\x1b[?1000h\x1b[?1006h\x1b[?2004h" : "\x1b[?2004h");
    const held = this.held ?? [];
    this.held = null;
    held.forEach((text) => this.print(text));
    this.draw();
  }

  close({ keep = true } = {}) {
    if (this.closed) return;
    this.pause();
    this.closed = true;
    // Leave the end of the conversation where it can still be read.
    if (this.fullscreen && keep) this.out.write(this.lines.slice(-this.rows * 3).join("\r\n") + "\r\n");
  }
}
