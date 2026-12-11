// The full interface: keeps the state, reacts to keys, and draws it with the files next to this one.
import { execFile, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { PassThrough } from "node:stream";
import type { Answer, ToolCall, UI } from "../../agent/types.ts";
import type { Settings } from "../../config/settings.ts";
import type { Frontend, Host } from "../frontend.ts";
import { Markdown } from "../markdown.ts";
import type { Theme } from "../theme.ts";
import { Activity, FRAME_MS } from "./activity.ts";
import { Editor, type Key, keyName } from "./editor.ts";
import { footer, type MenuItem, menuLines, shortcuts } from "./footer.ts";
import { loadHistory, saveHistory } from "./history.ts";
import { inputRows, Pastes } from "./input.ts";
import { truncate, wrap } from "./layout.ts";
import { approval, clean, duration, toolResult, toolTitle, userMessage, welcome, panelLines } from "./messages.ts";
import { type Cursor, type Output, Screen } from "./screen.ts";
import { Viewer } from "./viewer.ts";

/** Keys pressed just after a question appears were meant for something else, so they don't answer it. */
const GRACE_MS = 350;
/** How long a second Esc counts as a double press. */
const DOUBLE_MS = 800;
const MAX_LOG = 3000;

type DialogAnswer = { option: number } | { text: string } | null;
interface Dialog {
  title: string;
  body: string[];
  question: string;
  options: string[];
  selected: number;
  /** What to show next to the keys at the bottom if an answer can be typed. Null if only the options count. */
  typing: string | null;
  /** The option Shift+Tab chooses. */
  shiftTab?: number | undefined;
  opened: number;
  answer(result: DialogAnswer): void;
}

interface Input extends NodeJS.EventEmitter {
  setRawMode?(on: boolean): unknown;
  resume(): unknown;
  pause(): unknown;
}

export interface TuiOptions {
  host: Host;
  theme: Theme;
  settings: Settings["ui"];
  historyFile: string | null;
  input?: Input;
  output?: Output & { on?(event: "resize", f: () => void): unknown };
}

export function tui(opts: TuiOptions): Frontend {
  const { host, theme, settings } = opts;
  const input: Input = opts.input ?? process.stdin;
  const output = opts.output ?? process.stdout;
  const screen = new Screen(output, settings.fullscreen);
  const editor = new Editor({ vim: settings.vim, history: loadHistory(opts.historyFile) });
  const pastes = new Pastes();
  const activity = new Activity();
  let markdown = new Markdown(theme);

  let partial = ""; // the line the model is still writing
  let answering = false; // the current answer already has its bullet
  let thinking = "";
  /** Everything shown so far, in full, for the transcript view. Worked out only when it's opened. */
  const log: (() => string)[] = [];

  let dialog: Dialog | null = null;
  let menu = { items: [] as MenuItem[], selected: 0, from: 0, hidden: "" };
  let viewer: Viewer | null = null;
  let searching = false;
  let help = false;
  let stash = "";
  let hint = "";
  let armed: { key: string; at: number } | null = null; // the first half of a double press
  let customStatus = "";

  let work: Parameters<Frontend["busy"]>[0] = null;
  let waiting: ((line: string | null) => void) | null = null;
  let leaving = false;
  const queue: string[] = [];
  let closed = false;

  // --- printing

  function commit(short: string[] | string, full: () => string = () => [short].flat().join("\n")) {
    log.push(full);
    if (log.length > MAX_LOG) log.shift();
    const text = [short].flat();
    if (text.length) screen.print(text.join("\n"));
  }

  /** Finishes the line the model was writing, so something else can follow it. */
  function flush() {
    if (partial) commitAnswer([partial]);
    partial = "";
    answering = false;
    thinking = "";
  }

  const bullet = (line: string, first: boolean) => (first ? `${theme.paint("bold", "⏺")} ${line}` : line && `  ${line}`);

  function commitAnswer(lines: string[]) {
    for (const raw of lines) {
      if (!answering && !raw.trim()) continue;
      const line = markdown.line(raw);
      if (line === null) continue;
      commit([...(answering ? [] : [""]), bullet(line, !answering)]);
      answering = true;
    }
  }

  const print = (text: string) => {
    flush();
    commit(text);
    render();
  };

  /** A short reaction under what came before it. */
  const note = (text: string) => text.split("\n").map((l, i) => (i ? "     " : theme.paint("dim", "  ⎿  ")) + l);

  // --- drawing

  function render() {
    if (closed || viewer) return;
    const { columns } = screen;
    const lines: string[] = [];
    const row = (s: string, hang = 0) => lines.push(...wrap(s, columns, hang));
    const preview = partial.trim() ? markdown.preview(partial) : null;
    if (preview !== null) {
      if (!answering) lines.push("");
      row(bullet(preview, !answering), 2);
    }
    lines.push(...activity.tools(theme, columns));

    let cursor: Cursor | null = null;
    const box = (prompt: string, placeholder = "") => {
      const r = inputRows(theme, editor, columns, Math.max(3, Math.floor(screen.rows / 3)), prompt, placeholder);
      cursor = { row: lines.length + r.cursor.row, column: r.cursor.column };
      lines.push(...r.rows);
    };

    if (dialog) {
      lines.push("", theme.paint("accent", "─".repeat(columns)), ` ${theme.paint("accent", theme.paint("bold", dialog.title))}`);
      if (dialog.body.length) lines.push("");
      dialog.body.forEach((l) => row(l, 2));
      if (dialog.body.length) lines.push("");
      row(` ${dialog.question}`, 1);
      // A long list shows the part around the selected option.
      const most = Math.max(4, Math.min(12, screen.rows - 10));
      const from = Math.max(0, Math.min(dialog.selected - Math.floor(most / 2), dialog.options.length - most));
      dialog.options.slice(from, from + most).forEach((o, i) => {
        const n = from + i;
        const line = ` ${n === dialog!.selected ? "❯" : " "} ${n + 1}. ${o}`;
        row(n === dialog!.selected ? theme.paint("accent", line) : line, 6);
      });
      lines.push("");
      if (editor.text) box("   ❯ ");
      else lines.push(theme.paint("dim", truncate(`   Esc to cancel${dialog.typing ? ` · ${dialog.typing}` : ""}`, columns)));
    } else {
      if (work) lines.push(...activity.spinner(theme, columns, thinking));
      lines.push(...activity.todoList(theme, columns));
      const { panels, status } = host.extras();
      lines.push(...panels.flatMap((p) => panelLines(theme, columns, p)));
      lines.push("", theme.paint("dim", "─".repeat(columns)));
      box(searching ? "search: " : editor.text.startsWith("!") ? "! " : "❯ ", work ? "Type to add something while it works" : "");
      lines.push(theme.paint("dim", "─".repeat(columns)));
      if (menu.items.length) lines.push(...menuLines(theme, columns, menu.items, menu.selected));
      else if (help) lines.push(...shortcuts(theme, columns));
      else {
        if (status.length) lines.push(`  ${theme.paint("dim", truncate(status.map((s) => `${clean(s.from)}: ${clean(s.text)}`).join(" · "), columns - 2))}`);
        if (customStatus) lines.push(`  ${truncate(customStatus, columns - 2)}`);
        lines.push(footer(theme, columns, host.status(), { vim: editor.vim ? editor.mode : "", hint, shell: editor.text.startsWith("!") }));
      }
    }
    screen.show(lines, cursor);
  }

  function refresh(extrasOnly = false) {
    if (settings.statusLine && !extrasOnly) {
      const child = execFile("/bin/sh", ["-c", settings.statusLine], { timeout: 5000 }, (err, stdout) => {
        // Colours are welcome; anything else that moves the cursor isn't.
        const line = stdout.split("\n")[0]!;
        customStatus = err ? "" : line.split(/(\x1b\[[0-9;]*m)/).map((p, i) => (i % 2 ? p : clean(p))).join("") + (line.includes("\x1b") ? "\x1b[0m" : "");
        render();
      });
      child.stdin?.on("error", () => {});
      child.stdin?.end(JSON.stringify(host.status()));
    }
    render();
  }

  // --- menus

  function updateMenu() {
    const before = editor.text.slice(0, editor.cursor);
    const file = /(?:^|\s)@(\S*)$/.exec(before);
    let items: MenuItem[] = [];
    let from = 0;
    if (searching) items = editor.search(editor.text).map((h) => ({ insert: h, label: clean(h.replace(/\s+/g, " ")), about: "", send: false }));
    else if (dialog) items = [];
    else if (/^\/\S*$/.test(before) && editor.cursor === editor.text.length) {
      items = host.commands().filter((c) => c.name.startsWith(before)).map((c) => ({ insert: c.name, label: clean(c.name), about: clean(c.about), send: true }));
      if (items.length === 1 && items[0]!.insert === before) items = [];
    } else if (file) {
      from = editor.cursor - file[1]!.length;
      items = host.files(file[1]!).map((f) => ({ insert: `${f} `, label: `+ ${clean(f)}`, about: "", send: false }));
    }
    if (menu.hidden === editor.text && !searching) items = [];
    items = items.slice(0, 8);
    const same = items.length === menu.items.length && items.every((m, i) => m.insert === menu.items[i]!.insert);
    menu = { ...menu, items, from, selected: same ? menu.selected : 0 };
  }

  function acceptMenu() {
    const item = menu.items[menu.selected]!;
    if (searching) {
      searching = false;
      editor.set(item.insert);
    } else editor.set(editor.text.slice(0, menu.from) + item.insert + editor.text.slice(editor.cursor), menu.from + item.insert.length);
    menu.hidden = editor.text;
    menu.items = [];
  }

  // --- sending

  const showPrompt = (shown: string, line: string) => {
    flush();
    commit(["", ...userMessage(theme, screen.columns, shown)], () => `\n${userMessage(theme, screen.columns, line).join("\n")}`);
    render();
  };

  function send() {
    const shown = editor.text.trim();
    if (!shown) return;
    editor.take();
    const line = pastes.unfold(shown);
    saveHistory(opts.historyFile, line);
    if (!work) return deliver(line, shown);
    showPrompt(shown, line);
    work.typed(line);
  }

  function deliver(line: string, shown = line) {
    if (!waiting) return void queue.push(line);
    const resolve = waiting;
    waiting = null;
    showPrompt(shown, line);
    resolve(line);
  }

  /** Runs a command as if it had been typed. */
  const run = (line: string) => (work ? work.typed(line) : deliver(line));

  function quit() {
    leaving = true; // a command may still be running, in which case nobody is waiting yet
    const resolve = waiting;
    waiting = null;
    resolve?.(null);
  }

  // --- keys

  /** True for the second press of a key in a short time; the first one shows what a second would do. */
  function twice(key: string, message: string): boolean {
    const again = armed?.key === key && Date.now() - armed.at < DOUBLE_MS;
    armed = again ? null : { key, at: Date.now() };
    if (!again) {
      hint = message;
      setTimeout(() => {
        if (hint !== message) return;
        hint = "";
        render();
      }, DOUBLE_MS).unref();
    }
    return again;
  }

  function press(sequence: string | undefined, key: Key) {
    const k: Key = { ...key, sequence };
    const name = keyName(k);
    if (viewer) {
      if (viewer.press(name, sequence ?? "")) closeViewer();
      return;
    }
    hint = "";
    const helpWasOpen = help;
    help = false;
    const normal = editor.vim && editor.mode === "normal";
    if (dialog && Date.now() - dialog.opened < GRACE_MS && name !== "ctrl+c") return;

    const extras = host.extras().keys;
    const shortcut = settings.keys[name] ?? (Object.hasOwn(extras, name) ? extras[name] : undefined);
    if (shortcut && !dialog) return run(shortcut);

    if (name === "ctrl+c") {
      if (dialog) dialog.answer(null);
      if (work) work.interrupt();
      else if (editor.text) editor.take();
      else if (twice("ctrl+c", "Press Ctrl+C again to exit")) return quit();
    } else if (name === "ctrl+d" && !editor.text && !work && !dialog) return quit();
    else if (name === "ctrl+l") output.write("\x1b[2J\x1b[H");
    else if (name === "ctrl+z") return suspend();
    else if (name === "ctrl+g") editOutside();
    else if (name === "ctrl+o") return openViewer();
    else if (name === "pageup") screen.scroll(screen.page);
    else if (name === "pagedown") screen.scroll(-screen.page);
    else if (dialog) dialogKey(dialog, name, k);
    else if (name === "ctrl+t") activity.showTodos = !activity.showTodos;
    else if (name === "ctrl+r" && !normal) searching = !searching;
    else if (name === "ctrl+s") {
      const text = editor.text;
      editor.set(stash);
      stash = text;
      if (stash) hint = "Prompt set aside. Ctrl+S brings it back.";
    } else if (name === "alt+p") return run("/model");
    else if (name === "shift+tab") host.nextMode();
    else if (menu.items.length && (name === "up" || name === "down")) {
      menu.selected = (menu.selected + (name === "up" ? -1 : 1) + menu.items.length) % menu.items.length;
      return render();
    } else if (menu.items.length && (name === "tab" || name === "return")) {
      const { send: now } = menu.items[menu.selected]!;
      acceptMenu();
      if (now && name === "return") send();
    } else if (menu.items.length && name === "escape") {
      menu.hidden = editor.text;
      searching = false;
    } else if (name === "escape" && searching) searching = false;
    else if (name === "escape" && editor.vim && editor.mode === "insert" && editor.text) editor.press(k);
    else if (name === "escape" && work) work.interrupt();
    else if (name === "escape") {
      if (normal) editor.press(k);
      else if (editor.text) {
        if (twice("escape", "Press Esc again to clear")) editor.set("");
      } else if (!helpWasOpen && twice("escape", "Press Esc again to rewind")) return run("/rewind");
    } else if (sequence === "?" && !editor.text && !normal) help = !helpWasOpen;
    else if (name === "tab") {
      // nothing to complete
    } else if (editor.press(k)) send();
    updateMenu();
    render();
  }

  function dialogKey(d: Dialog, name: string, k: Key) {
    const direct = !editor.text && /^[1-9]$/.test(k.sequence ?? "") ? Number(k.sequence) - 1 : -1;
    if (direct >= 0 && direct < d.options.length) d.answer({ option: direct });
    else if (name === "escape") d.answer(null);
    else if (name === "shift+tab") {
      if (d.shiftTab !== undefined) d.answer({ option: d.shiftTab });
    } else if (!editor.text && (name === "up" || name === "down")) d.selected = (d.selected + (name === "up" ? -1 : 1) + d.options.length) % d.options.length;
    else if (name === "return" && !editor.text.trim()) d.answer({ option: d.selected });
    else if (name !== "tab" && d.typing && editor.press(k)) d.answer({ text: pastes.unfold(editor.text.trim()) });
  }

  function openDialog(d: Omit<Dialog, "opened" | "answer">, signal?: AbortSignal): Promise<DialogAnswer> {
    flush();
    if (viewer) closeViewer();
    // Anything half typed is put back afterwards.
    const draft = { text: editor.text, cursor: editor.cursor };
    return new Promise((resolve) => {
      const answer: Dialog["answer"] = (result) => {
        signal?.removeEventListener("abort", cancel);
        dialog = null;
        editor.set(draft.text, draft.cursor);
        updateMenu();
        render();
        resolve(result);
      };
      const cancel = () => answer(null);
      if (signal?.aborted) return resolve(null);
      signal?.addEventListener("abort", cancel, { once: true });
      // What doesn't fit goes above, where it can be scrolled to: nobody should approve what they can't see.
      const height = d.body.reduce((n, l) => n + wrap(l, screen.columns, 2).length, 0);
      if (height > screen.rows - d.options.length - 10) {
        commit(["", ...d.body]);
        d = { ...d, body: ["  (shown in full above)"] };
      }
      editor.set("");
      dialog = { ...d, opened: Date.now(), answer };
      searching = help = false;
      menu.items = [];
      notify(`${d.title}: ${d.question}`);
      render();
    });
  }

  function notify(message: string) {
    if (settings.notifications === "off" || opts.output) return;
    if (settings.notifications === "desktop" && process.platform === "darwin") {
      // The text is passed as an argument, so nothing in it can be run as a script.
      const script = ["on run argv", 'display notification (item 1 of argv) with title "harness"', "end run"];
      spawn("/usr/bin/osascript", [...script.flatMap((l) => ["-e", l]), clean(message).slice(0, 200)], { stdio: "ignore" }).on("error", () => {});
    } else output.write("\x07");
  }

  // --- handing over the terminal

  function openViewer() {
    screen.pause();
    viewer = new Viewer(output, theme, log.map((full) => full()).join("\n"));
  }

  function closeViewer() {
    viewer?.close();
    viewer = null;
    screen.resume();
    render();
  }

  function editOutside() {
    const command = process.env.VISUAL || process.env.EDITOR || "vi";
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "harness-edit-"));
    const file = path.join(dir, "prompt.md");
    fs.writeFileSync(file, pastes.unfold(editor.text), { mode: 0o600 });
    release();
    spawnSync("/bin/sh", ["-c", `${command} "$1"`, "sh", file], { stdio: "inherit" });
    editor.set(fs.readFileSync(file, "utf8").replace(/\n$/, ""));
    fs.rmSync(dir, { recursive: true });
    take();
  }

  function suspend() {
    release();
    process.once("SIGCONT", take);
    process.kill(process.pid, "SIGTSTP");
  }

  const release = () => {
    screen.pause();
    input.setRawMode?.(false);
    input.pause();
  };
  const take = () => {
    input.setRawMode?.(true);
    input.resume();
    screen.resume();
    render();
  };

  // --- input: mouse reports are taken out before the keys are worked out

  const keys = new PassThrough();
  let pasted: string | null = null;
  // Esc alone looks like the start of an arrow key, so it counts only once nothing has followed for a moment.
  readline.emitKeypressEvents(keys, { escapeCodeTimeout: 50 } as unknown as readline.Interface);
  keys.on("keypress", (sequence: string | undefined, key: Key) => {
    if (key.name === "paste-start") pasted = "";
    else if (key.name === "paste-end") {
      const text = (pasted ?? "").replace(/\r\n?/g, "\n");
      pasted = null;
      if (viewer || (dialog && (!dialog.typing || Date.now() - dialog.opened < GRACE_MS))) return;
      editor.insert(pastes.fold(text));
      updateMenu();
      render();
    } else if (pasted !== null) pasted += sequence ?? "";
    else press(sequence, key);
  });
  const onData = (data: Buffer) => {
    const rest = data.toString("latin1").replace(/\x1b\[<(\d+);\d+;\d+[Mm]/g, (_, button) => {
      if (button === "64") (viewer ?? screen).scroll(3);
      if (button === "65") (viewer ?? screen).scroll(-3);
      return "";
    });
    if (rest) keys.write(Buffer.from(rest, "latin1"));
  };
  input.setRawMode?.(true);
  input.on("data", onData);
  input.resume();
  output.on?.("resize", () => {
    screen.resized();
    viewer?.resized();
    render();
  });
  const clock = setInterval(() => work && !dialog && render(), FRAME_MS);
  clock.unref();

  // --- what the agent shows

  const ui: UI = {
    text(delta) {
      activity.got(delta);
      thinking = "";
      const lines = (partial + clean(delta)).split("\n");
      partial = lines.pop()!;
      commitAnswer(lines);
      render();
    },
    progress(delta) {
      activity.got(delta);
      if (partial) flush();
      thinking = (thinking + clean(delta)).slice(-2000);
      render();
    },
    info: (message) => print(`\n${note(theme.paint("warn", clean(message))).join("\n")}`),
    todos(items) {
      activity.todos = items;
      render();
    },
    toolStart(call) {
      flush();
      const parent = call.agent?.call ? activity.running.get(call.agent.call) : undefined;
      if (parent) parent.inner.push(call);
      else activity.running.set(call.id, { call, started: Date.now(), inner: [] });
      render();
    },
    toolEnd(call, ok, out) {
      const entry = activity.running.get(call.id);
      activity.running.delete(call.id);
      const outcome = { ok, output: out, uses: entry?.inner.length ?? 0, ms: Date.now() - (entry?.started ?? Date.now()) };
      const block = (full: boolean) => {
        const { columns } = screen;
        return ["", ...toolTitle(theme, columns, call, ok ? "ok" : "failed", full), ...toolResult(theme, columns, call, outcome, full)];
      };
      flush();
      // A subagent's calls are only counted, and the to-do list and answers are already on screen.
      const quiet = call.agent?.call !== undefined || (ok && (call.name === "Todo" || call.name === "AskUser"));
      commit(quiet ? [] : block(false), () => block(true).join("\n"));
      render();
    },
    async choose({ question, detail, options }, signal) {
      if (detail) {
        const md = new Markdown(theme);
        print(`\n${detail.split("\n").map((l) => md.line(clean(l))).filter((l) => l !== null).map((l) => `  ${l}`).join("\n")}`);
      }
      const r = await openDialog(
        { title: detail ? "Ready to go?" : "Question", body: [], question: clean(question), options: options.map(clean), selected: 0, typing: "or type your own answer" }, signal,
      );
      const answer = r === null ? null : "option" in r ? options[r.option]! : r.text;
      print(`\n${theme.paint("bold", "⏺")} ${clean(question)}\n${note(theme.paint("dim", answer === null ? "No answer" : clean(answer))).join("\n")}`);
      return answer;
    },
    async ask(q, signal): Promise<Answer> {
      const box = approval(theme, screen.columns, q);
      const options = ["Yes", ...(q.canAlways ? [box.always] : []), "No"];
      // What can't be approved for good is risky, so Enter alone declines it.
      const r = await openDialog({
        title: box.title, body: box.body, question: box.question, options, selected: q.canAlways ? 0 : options.length - 1,
        typing: "or type what to do instead", shiftTab: q.canAlways && box.always.includes("shift+tab") ? 1 : undefined,
      }, signal);
      if (signal.aborted) return { answer: "no", note: "interrupted" };
      if (r && "text" in r) return { answer: "no", note: r.text };
      return { answer: r?.option === 0 ? "yes" : r?.option === 1 && q.canAlways ? "always" : "no" };
    },
  };

  refresh();
  return {
    ui,
    theme,
    print,
    result: (text) => print(note(text.trimEnd()).join("\n")),
    welcome: (about) => print(welcome(theme, screen.columns, about).join("\n")),
    read(signal) {
      if (leaving) return Promise.resolve(null);
      refresh();
      const next = queue.shift();
      if (next !== undefined) return new Promise((resolve) => ((waiting = resolve), deliver(next)));
      return new Promise((resolve) => {
        const onAbort = () => {
          waiting = null;
          resolve("");
        };
        if (signal.aborted) return resolve("");
        signal.addEventListener("abort", onAbort, { once: true });
        waiting = (line) => {
          signal.removeEventListener("abort", onAbort);
          resolve(line);
        };
      });
    },
    async pick(question, items) {
      const shown = items.map((i) => truncate(clean(i.replace(/\s+/g, " ")), screen.columns - 10));
      const r = await openDialog({ title: "Choose", body: [], question: clean(question), options: shown, selected: 0, typing: null });
      return r && "option" in r ? r.option : null;
    },
    takeBack(line) {
      if (!editor.text) editor.set(line);
      hint = "Nothing had come yet, so your message is back here.";
      render();
    },
    busy(w) {
      flush();
      if (w) {
        activity.start();
        markdown = new Markdown(theme);
      } else {
        // Anything still running was interrupted.
        for (const { call } of activity.running.values()) {
          commit(["", ...toolTitle(theme, screen.columns, call, "failed"), ...note(theme.paint("error", "Interrupted"))]);
        }
        activity.running.clear();
        if (activity.todos.every((t) => t.status === "done")) activity.todos = [];
        if (activity.ms > 30_000) commit(["", theme.paint("dim", `✻ Worked for ${duration(activity.ms)}`)]);
        if (activity.ms > 10_000) notify("Done");
      }
      work = w;
      refresh();
    },
    refresh,
    toggleVim() {
      editor.vim = !editor.vim;
      editor.mode = "insert";
      refresh();
      return editor.vim;
    },
    close() {
      if (closed) return;
      if (viewer) closeViewer();
      flush();
      render();
      closed = true;
      clearInterval(clock);
      input.off("data", onData);
      input.setRawMode?.(false);
      input.pause();
      screen.close();
    },
  };
}
