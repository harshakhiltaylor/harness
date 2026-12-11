// Measures and wraps styled text for a terminal.
const SGR = /\x1b\[[0-9;:]*m/y;
const segments = new Intl.Segmenter();
export const graphemes = (s: string) => Array.from(segments.segment(s), (x) => x.segment);

/** Columns one visible character takes up. */
function cell(g: string): number {
  const c = g.codePointAt(0)!;
  if (c < 0x300) return c < 0x20 || (c >= 0x7f && c < 0xa0) ? 0 : 1;
  if (/^[\p{Mn}\p{Me}\p{Cf}]/u.test(g)) return 0;
  if (/\p{Emoji_Presentation}|️/u.test(g)) return 2;
  const wide = (c >= 0x1100 && c <= 0x115f) || (c >= 0x2e80 && c <= 0xa4cf) || (c >= 0xac00 && c <= 0xd7a3) ||
    (c >= 0xf900 && c <= 0xfaff) || (c >= 0xfe30 && c <= 0xfe6f) || (c >= 0xff00 && c <= 0xff60) || (c >= 0xffe0 && c <= 0xffe6) ||
    (c >= 0x20000 && c <= 0x3fffd);
  return wide ? 2 : 1;
}

export const width = (s: string) => graphemes(s.replace(/\x1b\[[0-9;:]*m/g, "")).reduce((n, g) => n + cell(g), 0);

/** How far to indent the later rows of a line, so they line up with its text and not with its bullet or number. */
export const hangOf = (line: string) =>
  width(/^ *(?:[⏺•⎿❯✻] +|\d+ [-+ ] |\d+\. )?/.exec(line.replace(/\x1b\[[0-9;:]*m/g, ""))![0]);

/**
 * Breaks one line into rows of at most `columns`, at spaces where it can, carrying styles over.
 * Rows after the first are indented by `hang`.
 */
export function wrap(line: string, columns: number, hang = 0): string[] {
  columns = Math.max(2, columns);
  if (hang > columns / 2) hang = 0;
  const rows: string[] = [];
  let row: { s: string; w: number }[] = [];
  let used = 0;
  let style = ""; // codes in force at the start of the row
  let active = ""; // codes in force now
  const push = (items: typeof row) => rows.push((rows.length ? " ".repeat(hang) : "") + style + items.map((x) => x.s).join("") + (active || style ? "\x1b[0m" : ""));

  for (let i = 0; i < line.length; ) {
    SGR.lastIndex = i;
    const code = SGR.exec(line)?.[0];
    if (code) {
      row.push({ s: code, w: 0 });
      active = /^\x1b\[0?m$/.test(code) ? "" : active + code;
      i += code.length;
      continue;
    }
    const next = line.indexOf("\x1b", i + 1);
    for (const g of graphemes(line.slice(i, next < 0 ? undefined : next))) {
      const w = cell(g);
      if (used + w > columns - (rows.length ? hang : 0)) {
        const space = row.findLastIndex((x) => x.s === " ");
        // Only break at a space that isn't just indentation.
        const at = space > 0 && row.slice(0, space).some((x) => x.w && x.s !== " ") ? space + 1 : row.length;
        const rest = row.slice(at);
        push(row.slice(0, at));
        // Styles that began after the break belong to the next row.
        style = stylesIn(style + row.slice(0, at).filter((x) => !x.w).map((x) => x.s).join(""));
        row = rest;
        used = row.reduce((n, x) => n + x.w, 0);
      }
      row.push({ s: g, w });
      used += w;
    }
    i = next < 0 ? line.length : next;
  }
  push(row);
  return rows;
}

const stylesIn = (codes: string) => codes.split(/\x1b\[0?m/).at(-1)!;

/** Cuts a line to fit, ending with an ellipsis. */
export function truncate(line: string, columns: number): string {
  if (width(line) <= columns) return line;
  return `${wrapHard(line, Math.max(1, columns - 1))}…\x1b[0m`;
}
function wrapHard(line: string, columns: number): string {
  let out = "";
  let used = 0;
  for (const part of line.split(/(\x1b\[[0-9;:]*m)/)) {
    if (part.startsWith("\x1b")) out += part;
    else for (const g of graphemes(part)) {
      if ((used += cell(g)) > columns) return out;
      out += g;
    }
  }
  return out;
}
