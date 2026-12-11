// Ctrl+O: the whole conversation with every tool's full output, in its own scrollable view.
import type { Theme } from "../theme.ts";
import { type Output, Screen } from "./screen.ts";

export class Viewer {
  private screen: Screen;
  private theme: Theme;

  constructor(output: Output, theme: Theme, text: string) {
    this.theme = theme;
    this.screen = new Screen(output, true);
    this.screen.print(text);
    this.resized();
  }

  resized() {
    const { columns } = this.screen;
    this.screen.show([
      this.theme.paint("dim", "─".repeat(columns)),
      this.theme.paint("dim", "  Full transcript · ↑↓ or PageUp/PageDown to scroll · ctrl+o or q to close"),
    ], null);
  }

  scroll(rows: number) {
    this.screen.scroll(rows);
  }

  /** Returns true if the key closes the view. */
  press(name: string, sequence: string): boolean {
    const { page } = this.screen;
    const moves: Record<string, number> = { up: 1, down: -1, k: 1, j: -1, pageup: page, pagedown: -page, b: page, space: -page, home: 1e9, g: 1e9, end: -1e9 };
    if (sequence === "G") this.screen.scroll(-1e9);
    else if (moves[name]) this.screen.scroll(moves[name]);
    return ["ctrl+o", "q", "escape", "ctrl+c"].includes(name);
  }

  close() {
    this.screen.close({ keep: false });
  }
}
