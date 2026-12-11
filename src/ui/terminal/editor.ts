// The text box you type in: ordinary and Emacs-style keys, and Vim keys if you turn them on.
import { graphemes } from "./layout.ts";

export interface Key {
  name?: string | undefined;
  sequence?: string | undefined;
  ctrl?: boolean;
  meta?: boolean;
  shift?: boolean;
}

/** The name used in settings, such as ctrl+g or shift+tab. */
export const keyName = (k: Key) => k.name === "escape" ? "escape" : // Node reports it as Alt+Esc
  `${k.ctrl ? "ctrl+" : ""}${k.meta ? "alt+" : ""}${k.shift && k.name && k.name.length > 1 ? "shift+" : ""}${k.name ?? ""}`;

type Span = [from: number, to: number];

export class Editor {
  text = "";
  cursor = 0;
  vim: boolean;
  /** Only with Vim keys. */
  mode: "insert" | "normal" = "insert";
  private history: string[];
  private at: number; // position in history; history.length means the new text
  private draft = "";
  private cut = "";
  private cutLines = false;
  private undos: { text: string; cursor: number }[] = [];
  private redos: { text: string; cursor: number }[] = [];
  private pending = ""; // a Vim command typed so far, such as 2d

  constructor(opts: { vim?: boolean; history?: string[] } = {}) {
    this.vim = opts.vim ?? false;
    this.history = opts.history ?? [];
    this.at = this.history.length;
  }

  set(text: string, cursor = text.length) {
    this.remember();
    this.text = text;
    this.cursor = cursor;
  }

  /** Empties the box and returns what was in it. */
  take(): string {
    const { text } = this;
    if (text.trim() && this.history.at(-1) !== text) this.history.push(text);
    this.at = this.history.length;
    this.text = this.draft = this.pending = "";
    this.cursor = 0;
    this.undos = [];
    this.redos = [];
    this.mode = "insert";
    return text;
  }

  insert(s: string) {
    if (!s) return;
    this.remember();
    this.text = this.text.slice(0, this.cursor) + s + this.text.slice(this.cursor);
    this.cursor += s.length;
  }

  private remember() {
    if (this.undos.at(-1)?.text === this.text) return;
    this.undos.push({ text: this.text, cursor: this.cursor });
    if (this.undos.length > 200) this.undos.shift();
    this.redos = [];
  }

  private restore(from: typeof this.undos, to: typeof this.undos) {
    const last = from.pop();
    if (!last) return;
    to.push({ text: this.text, cursor: this.cursor });
    Object.assign(this, last);
  }

  private remove([from, to]: Span, keep = true, lines = false) {
    if (from === to) return;
    this.remember();
    if (keep) [this.cut, this.cutLines] = [this.text.slice(from, to), lines];
    this.text = this.text.slice(0, from) + this.text.slice(to);
    this.cursor = from;
  }

  private left = (n = this.cursor) => n - (graphemes(this.text.slice(0, n)).at(-1)?.length ?? 0);
  private right = (n = this.cursor) => n + (graphemes(this.text.slice(n, n + 40))[0]?.length ?? 0);
  private lineStart = (n = this.cursor) => this.text.lastIndexOf("\n", n - 1) + 1;
  private lineEnd = (n = this.cursor) => {
    const end = this.text.indexOf("\n", n);
    return end < 0 ? this.text.length : end;
  };
  private wordLeft() {
    return this.text.slice(0, this.cursor).search(/[\p{L}\p{N}_]+[^\p{L}\p{N}_]*$|[^\p{L}\p{N}_]+$/u) >= 0
      ? this.text.slice(0, this.cursor).search(/[\p{L}\p{N}_]+[^\p{L}\p{N}_]*$|[^\p{L}\p{N}_]+$/u) : 0;
  }
  private wordRight() {
    return this.cursor + /^[^\p{L}\p{N}_]*[\p{L}\p{N}_]*/u.exec(this.text.slice(this.cursor))![0].length;
  }

  /** Moves up or down a line. False at the first or last one. */
  private vertical(by: 1 | -1): boolean {
    const start = this.lineStart();
    const column = this.cursor - start;
    if (by < 0 ? start === 0 : this.lineEnd() === this.text.length) return false;
    const target = by < 0 ? this.lineStart(start - 1) : this.lineEnd() + 1;
    this.cursor = Math.min(target + column, this.lineEnd(target));
    return true;
  }

  private recall(by: 1 | -1) {
    const next = this.at + by;
    if (next < 0 || next > this.history.length) return;
    if (this.at === this.history.length) this.draft = this.text;
    this.at = next;
    this.text = this.history[next] ?? this.draft;
    this.cursor = this.text.length;
  }

  /** Earlier prompts containing the text, newest first. */
  search = (text: string) => [...new Set(this.history.filter((h) => h.includes(text)).reverse())].slice(0, 8);

  /** Returns true if the prompt should be sent. */
  press(k: Key): boolean {
    if (this.vim && this.mode === "normal") return this.vimPress(k);
    const name = keyName(k);
    if (name === "return") {
      // A backslash at the end of a line continues it, as in a shell.
      if (this.text[this.cursor - 1] === "\\") {
        this.remove([this.cursor - 1, this.cursor], false);
        this.insert("\n");
        return false;
      }
      return true;
    }
    const actions: Record<string, () => void> = {
      "alt+return": () => this.insert("\n"), "shift+return": () => this.insert("\n"), enter: () => this.insert("\n"), "ctrl+j": () => this.insert("\n"),
      left: () => (this.cursor = this.left()), "ctrl+b": () => (this.cursor = this.left()),
      right: () => (this.cursor = this.right()), "ctrl+f": () => (this.cursor = this.right()),
      home: () => (this.cursor = this.lineStart()), "ctrl+a": () => (this.cursor = this.lineStart()),
      end: () => (this.cursor = this.lineEnd()), "ctrl+e": () => (this.cursor = this.lineEnd()),
      "alt+b": () => (this.cursor = this.wordLeft()), "alt+left": () => (this.cursor = this.wordLeft()), "ctrl+left": () => (this.cursor = this.wordLeft()),
      "alt+f": () => (this.cursor = this.wordRight()), "alt+right": () => (this.cursor = this.wordRight()), "ctrl+right": () => (this.cursor = this.wordRight()),
      up: () => this.vertical(-1) || this.recall(-1), "ctrl+p": () => this.recall(-1),
      down: () => this.vertical(1) || this.recall(1), "ctrl+n": () => this.recall(1),
      backspace: () => this.remove([this.left(), this.cursor], false), "ctrl+h": () => this.remove([this.left(), this.cursor], false),
      delete: () => this.remove([this.cursor, this.right()], false), "ctrl+d": () => this.remove([this.cursor, this.right()], false),
      "ctrl+k": () => this.remove([this.cursor, this.cursor === this.lineEnd() ? this.right() : this.lineEnd()]),
      "ctrl+u": () => this.remove([this.lineStart(), this.cursor]),
      "ctrl+w": () => this.remove([this.wordLeft(), this.cursor]), "alt+backspace": () => this.remove([this.wordLeft(), this.cursor]),
      "alt+d": () => this.remove([this.cursor, this.wordRight()]),
      "ctrl+y": () => this.insert(this.cut),
      "ctrl+_": () => this.restore(this.undos, this.redos), "ctrl+-": () => this.restore(this.undos, this.redos),
    };
    if (this.vim && name === "escape") {
      this.mode = "normal";
      if (this.cursor > this.lineStart()) this.cursor = this.left();
    } else if (actions[name]) actions[name]();
    else if (!k.ctrl && !k.meta && k.sequence && !/[\x00-\x1f\x7f]/.test(k.sequence)) this.insert(k.sequence);
    return false;
  }

  private vimPress(k: Key): boolean {
    const name = keyName(k);
    if (name === "return") return true;
    if (name === "ctrl+r") this.restore(this.redos, this.undos);
    if (name === "escape") this.pending = "";
    const arrows: Record<string, string> = { left: "h", right: "l", up: "k", down: "j", home: "0", end: "$", backspace: "h", delete: "x" };
    const c = arrows[name] ?? (k.ctrl || k.meta || !k.sequence || k.sequence.length > 2 ? "" : k.sequence);
    if (!c) return false;
    this.pending += c;
    const m = /^([1-9]\d*)?(?:([dcy])([1-9]\d*)?)?([\s\S]*)$/.exec(this.pending)!;
    const count = Number(m[1] ?? 1) * Number(m[3] ?? 1);
    const [operator, rest] = [m[2], m[4]!];
    if (!rest || /^[fFtTr]$/.test(rest) || rest === "g") return false; // not finished yet
    this.pending = "";
    if (operator) this.operate(operator, rest, count);
    else this.command(rest, count);
    if (this.mode === "normal" && this.cursor > this.lineStart() && this.cursor === this.lineEnd()) this.cursor = this.left();
    return false;
  }

  /** Where a Vim motion leads. Null if it isn't one, or goes nowhere. */
  private motion(m: string, count: number): number | null {
    const { text } = this;
    let p = this.cursor;
    const repeat = (f: () => number) => {
      for (let i = 0; i < count; i++) p = f();
      return p;
    };
    const kind = (i: number) => (/\s/.test(text[i] ?? " ") ? 0 : /[\p{L}\p{N}_]/u.test(text[i]!) ? 1 : 2);
    switch (m[0]) {
      case "h": return repeat(() => Math.max(this.lineStart(), this.left(p)));
      case "l": return repeat(() => Math.min(this.lineEnd(), this.right(p)));
      case "0": return this.lineStart();
      case "^": return this.lineStart() + /^\s*/.exec(text.slice(this.lineStart(), this.lineEnd()))![0].length;
      case "$": return this.lineEnd();
      case "w": return repeat(() => {
        const k = kind(p);
        while (p < text.length && k && kind(p) === k) p++;
        while (p < text.length && kind(p) === 0) p++;
        return p;
      });
      case "b": return repeat(() => {
        while (p > 0 && kind(p - 1) === 0) p--;
        const k = kind(p - 1);
        while (p > 0 && kind(p - 1) === k) p--;
        return p;
      });
      case "e": return repeat(() => {
        if (p < text.length) p++;
        while (p < text.length && kind(p) === 0) p++;
        const k = kind(p);
        while (p + 1 < text.length && kind(p + 1) === k) p++;
        return p;
      });
      case "G": return this.lineStart(text.length);
      case "g": return m === "gg" ? 0 : null;
      case "f": case "t": {
        let at = this.cursor;
        for (let i = 0; i < count; i++) at = text.indexOf(m.slice(1), at + 1);
        return at < 0 || at >= this.lineEnd() ? null : m[0] === "t" ? at - 1 : at;
      }
      case "F": case "T": {
        const at = this.cursor ? text.lastIndexOf(m.slice(1), this.cursor - 1) : -1;
        return at < this.lineStart() ? null : m[0] === "T" ? at + 1 : at;
      }
      default: return null;
    }
  }

  private operate(operator: string, m: string, count: number) {
    let span: Span;
    const inner = /^i[w"'`(){}[\]]$/.test(m);
    if (m === "i" || m === "a") {
      this.pending = `${count > 1 ? count : ""}${operator}${m}`; // wait for what to select
      return;
    }
    const lines = m === operator || m === "j" || m === "k" || m === "G" || m === "gg";
    if (lines) {
      let [from, to] = [this.lineStart(), this.lineEnd()];
      if (m === "G") to = this.text.length;
      else if (m === "gg") from = 0;
      else for (let i = m === operator ? 1 : 0; i < count; i++) m === "k" ? (from = this.lineStart(Math.max(0, from - 1))) : (to = this.lineEnd(Math.min(this.text.length, to + 1)));
      if (operator === "y") {
        [this.cut, this.cutLines] = [this.text.slice(from, to), true];
        return;
      }
      const content = this.text.slice(from, to);
      // dd takes the line break along; cc leaves an empty line to type on.
      if (operator === "d") this.remove(to < this.text.length ? [from, to + 1] : [Math.max(0, from - 1), to]);
      else this.remove([from, to]);
      [this.cut, this.cutLines] = [content, true];
      if (operator === "d") this.cursor = this.lineStart(Math.min(this.cursor, this.text.length));
      else this.mode = "insert";
      return;
    }
    if (inner) {
      const found = this.inside(m[1]!);
      if (!found) return;
      span = found;
    } else {
      // In Vim, cw changes to the end of the word and leaves the space after it.
      const real = operator === "c" && m === "w" && /\S/.test(this.text[this.cursor] ?? "") ? "e" : m;
      const to = this.motion(real, count);
      if (to === null) return;
      const inclusive = /^[eft]/.test(real) ? 1 : 0;
      span = to < this.cursor ? [to, this.cursor] : [this.cursor, Math.min(this.text.length, to + inclusive)];
    }
    if (operator === "y") {
      [this.cut, this.cutLines] = [this.text.slice(...span), false];
      this.cursor = span[0];
    } else this.remove(span);
    if (operator === "c") {
      this.cursor = span[0];
      this.mode = "insert";
    }
  }

  private inside(what: string): Span | null {
    const { text, cursor } = this;
    if (what === "w") {
      const word = /[\p{L}\p{N}_]/u;
      const same = (i: number) => i >= 0 && i < text.length && word.test(text[i]!) === word.test(text[cursor] ?? " ") && text[i] !== "\n";
      let [a, b] = [cursor, cursor];
      while (same(a - 1)) a--;
      while (same(b)) b++;
      return [a, b];
    }
    const pair = ["()", "{}", "[]", '""', "''", "``"].find((p) => p.includes(what))!;
    const a = text.lastIndexOf(pair[0]!, cursor);
    const b = text.indexOf(pair[1]!, Math.max(cursor, a + 1));
    return a < 0 || b < 0 ? null : [a + 1, b];
  }

  private command(c: string, count: number) {
    const insertAt = (n: number) => {
      this.cursor = n;
      this.mode = "insert";
    };
    if (c[0] === "r" && c.length > 1) {
      const end = this.right();
      if (this.cursor < this.lineEnd()) {
        const at = this.cursor;
        this.remove([at, end], false);
        this.insert(c.slice(1));
        this.cursor = at;
      }
      return;
    }
    switch (c) {
      case "i": return insertAt(this.cursor);
      case "a": return insertAt(Math.min(this.lineEnd(), this.right()));
      case "I": return insertAt(this.motion("^", 1)!);
      case "A": return insertAt(this.lineEnd());
      case "o": insertAt(this.lineEnd()); return this.insert("\n");
      case "O": {
        const at = this.lineStart();
        insertAt(at);
        this.insert("\n");
        this.cursor = at;
        return;
      }
      case "x": return this.remove([this.cursor, this.motion("l", count)!]);
      case "X": return this.remove([this.motion("h", count)!, this.cursor]);
      case "D": return this.remove([this.cursor, this.lineEnd()]);
      case "C": this.remove([this.cursor, this.lineEnd()]); this.mode = "insert"; return;
      case "Y": return this.operate("y", "y", count);
      case "S": return this.operate("c", "c", 1);
      case "s": this.remove([this.cursor, this.motion("l", count)!]); this.mode = "insert"; return;
      case "u": return this.restore(this.undos, this.redos);
      case "p": case "P": {
        const text = this.cut.repeat(count);
        if (!text) return;
        if (this.cutLines) {
          const at = c === "p" ? this.lineEnd() : this.lineStart();
          this.cursor = at;
          this.insert(c === "p" ? `\n${this.cut}` : `${this.cut}\n`);
          this.cursor = c === "p" ? at + 1 : at;
        } else {
          if (c === "p") this.cursor = Math.min(this.lineEnd(), this.right());
          this.insert(text);
          this.cursor = this.left();
        }
        return;
      }
      case "j": case "k":
        for (let i = 0; i < count; i++) if (!this.vertical(c === "j" ? 1 : -1) && count === 1) this.recall(c === "j" ? 1 : -1);
        return;
      default: {
        const to = this.motion(c, count);
        if (to !== null) this.cursor = to;
      }
    }
  }
}
