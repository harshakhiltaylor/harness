// Turns the model's Markdown into styled lines.
import type { Theme } from "./theme.ts";

/** Styles Markdown one complete line at a time, so it works while the text is still arriving. */
export class Markdown {
  private fence = "";
  private theme: Theme;
  constructor(theme: Theme) {
    this.theme = theme;
  }

  /** Null for the lines that start and end a code block, which aren't shown. */
  line(text: string): string | null {
    const t = this.theme;
    const mark = /^\s*(`{3,}|~{3,})/.exec(text)?.[1];
    if (this.fence) {
      if (mark && mark[0] === this.fence[0] && mark.length >= this.fence.length && text.trim() === mark) {
        this.fence = "";
        return null;
      }
      return t.paint("code", text);
    }
    if (mark) {
      this.fence = mark;
      return null;
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(text);
    if (heading) return t.paint("bold", heading[2]!.replace(/\*\*/g, ""));
    if (/^\s*>/.test(text)) return t.paint("dim", text);
    const bullet = /^(\s*)[-*] (.*)$/.exec(text);
    return bullet ? `${bullet[1]}• ${this.inline(bullet[2]!)}` : this.inline(text);
  }

  /** Styles a line that isn't finished yet, without taking it as the start or end of a code block. */
  preview(text: string): string | null {
    const { fence } = this;
    const styled = this.line(text);
    this.fence = fence;
    return styled;
  }

  private inline(text: string): string {
    return text.split(/(`[^`]+`)/).map((part, i) =>
      i % 2 ? this.theme.paint("code", part.slice(1, -1)) : part.replace(/\*\*(?=\S)(.+?)(?<=\S)\*\*/g, (_, s) => this.theme.paint("bold", s)),
    ).join("");
  }
}
