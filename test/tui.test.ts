import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import xterm from "@xterm/headless";
import type { ToolCall } from "../src/agent/types.ts";
import { loadSettings, type Settings } from "../src/config/settings.ts";
import { Markdown } from "../src/ui/markdown.ts";
import { Editor, type Key } from "../src/ui/terminal/editor.ts";
import { hangOf, truncate, width, wrap } from "../src/ui/terminal/layout.ts";
import type { Extras } from "../src/ui/frontend.ts";
import { tui } from "../src/ui/terminal/tui.ts";
import { Theme } from "../src/ui/theme.ts";
import { base, cleanups, root, state } from "./setup.ts";

let extras: Extras = { status: [], panels: [], keys: {} };
const plain = (s: string) => s.replace(/\x1b\[[0-9;:]*m/g, "");

/** Presses keys given as text, with names such as <escape> or <ctrl+a> for the others. */
function type(e: Editor, keys: string) {
  for (const k of keys.match(/<[a-z+]+_?>|[\s\S]/g) ?? []) {
    const parts = /^<([a-z+]+_?)>$/.exec(k)?.[1]?.split("+");
    const key: Key = parts
      ? { name: parts.at(-1)!, ctrl: parts.includes("ctrl"), meta: parts.includes("alt"), shift: parts.includes("shift") }
      : { name: k.toLowerCase(), sequence: k };
    e.press(key);
  }
  return e;
}

test("text is measured and wrapped by what the terminal shows", () => {
  assert.deepEqual(["abc", "日本", "👩‍👩‍👧", "é", "\x1b[1mhi\x1b[0m"].map(width), [3, 4, 2, 1, 2]);
  assert.deepEqual(wrap("the quick brown fox", 10), ["the quick ", "brown fox"]);
  assert.deepEqual(wrap("", 10), [""]);
  assert.deepEqual(wrap("日本語", 5), ["日本", "語"]);
  assert.deepEqual(wrap("    abcdefgh", 8), ["    abcd", "efgh"]);
  const styled = wrap("\x1b[31mred words here\x1b[0m end", 10);
  assert.deepEqual(styled.map(plain), ["red words ", "here end"]);
  assert.ok(styled[1]!.startsWith("\x1b[31m"));
  assert.equal(plain(truncate("日本語です", 6)), "日本…");
  assert.deepEqual(wrap("⏺ one two three", 9, hangOf("⏺ one two three")), ["⏺ one ", "  two ", "  three"]);
  assert.deepEqual(["  ⎿  x", "12 + code", "1. item", "plain", "  in"].map(hangOf), [5, 5, 3, 0, 2]);
});

test("ordinary editing keys", () => {
  const e = new Editor({ history: ["first", "second"] });
  type(e, "hello world<ctrl+a>X<ctrl+e>Y<alt+b><ctrl+k>");
  assert.equal(e.text, "Xhello ");
  type(e, "<ctrl+y><ctrl+w><ctrl+w>");
  assert.equal(e.text, "");
  type(e, "<ctrl+_>");
  assert.equal(e.text, "Xhello ");
  type(e, "<ctrl+u>draft<up><up>");
  assert.equal(e.text, "first");
  type(e, "<down><down>");
  assert.equal(e.text, "draft");
  type(e, "<alt+return>two<up><home>>");
  assert.equal(e.text, ">draft\ntwo");
  e.set("👩‍👩‍👧");
  type(e, "<backspace>");
  assert.equal(e.text, "");
  e.set("line\\");
  assert.equal(e.press({ name: "return" }), false);
  assert.equal(e.text, "line\n");
  assert.equal(e.press({ name: "return" }), true);
  assert.deepEqual(new Editor({ history: ["npm test", "x", "npm run", "npm test"] }).search("npm"), ["npm test", "npm run"]);
});

test("Vim keys", () => {
  const run = (text: string, keys: string, at = 0) => {
    const e = new Editor({ vim: true });
    e.set(text);
    type(e, "<escape>");
    e.cursor = at;
    return type(e, keys);
  };
  const cases: [string, string, string, number?][] = [
    ["one two three", "dw", "two three"], ["one two three", "2dw", "three"], ["one two three", "d2w", "three"], ["one two", "cwX<escape>", "X two"],
    ["one two", "wD", "one "], ["one two", "de", " two"], ["say (a b) x", 'ci(new<escape>', "say (new) x", 6], ['a "b c" d', 'di"', 'a "" d', 4],
    ["a-b-c", "df-", "b-c"], ["a-b-c", "dt-", "-b-c"], ["a,b,c", "dF,", "a,bc", 4], ["abc", "x", "bc"], ["abc", "3x", ""], ["abc", "rZ", "Zbc"],
    ["l1\nl2\nl3", "dd", "l2\nl3"], ["l1\nl2\nl3", "jdd", "l1\nl3"], ["l1\nl2\nl3", "2dd", "l3"], ["l1\nl2", "jdd", "l1"], ["l1\nl2", "ddp", "l2\nl1"],
    ["l1\nl2", "yyP", "l1\nl1\nl2"], ["l1\nl2", "ccX<escape>", "X\nl2"], ["l1\nl2\nl3", "dj", "l3"], ["l1\nl2\nl3", "jdG", "l1"],
    ["ab", "oX<escape>", "ab\nX"], ["ab", "OX<escape>", "X\nab"], ["ab", "AX<escape>", "abX"], ["ab", "xu", "ab"], ["ab", "xu<ctrl+r>", "b"],
    ["one two", "ywP", "one one two"], ["one two", "wyiwP", "one twotwo"], ["one two", "diw", " two", 1],
  ];
  for (const [text, keys, expected, at] of cases) assert.equal(run(text, keys, at).text, expected, `${JSON.stringify(text)} ${keys}`);
  const e = run("ab", "i");
  assert.equal(e.mode, "insert");
  assert.equal(run("one", "qzZ!").text, "one"); // unknown commands do nothing
});

test("Markdown is styled line by line, and a half-written line changes nothing", () => {
  const md = new Markdown(new Theme("dark"));
  assert.match(md.line("## Title")!, /^\x1b\[1mTitle/);
  assert.equal(plain(md.line("- use `a*b` and **bold**")!), "• use a*b and bold");
  md.preview("```js");
  assert.equal(plain(md.line("**still prose**")!), "still prose");
  assert.equal(md.line("```js"), null);
  assert.equal(plain(md.line("**not bold**")!), "**not bold**");
  md.line("```");
  assert.equal(plain(md.line("**bold**")!), "bold");
});

function start(ui: Partial<Settings["ui"]> = {}, size = { columns: 60, rows: 20 }) {
  const term = new xterm.Terminal({ cols: size.columns, rows: size.rows, scrollback: 1000, allowProposedApi: true });
  const input = Object.assign(new PassThrough(), { setRawMode() {} });
  const raw: string[] = [];
  let onResize = () => {};
  const output = {
    ...size,
    write: (s: string) => (raw.push(s), term.write(s)),
    on: (_: "resize", f: () => void) => void (onResize = f),
  };
  let mode = "default";
  const front = tui({
    input, output, theme: new Theme("dark"), historyFile: path.join(base, "history.jsonl"),
    settings: { ...loadSettings(root, state).ui, ...ui },
    host: {
      extras: () => extras, status: () => ({ mode, model: "test-model", contextTokens: 50, contextLimit: 100, costUsd: 0, project: "proj", branch: "main" }),
      commands: () => [{ name: "/help", about: "show help" }, { name: "/model", about: "change model" }, { name: "/mode", about: "change mode" }],
      files: (part) => ["src/a.ts", "src/b.ts"].filter((f) => f.includes(part)),
      nextMode: () => void (mode = "plan"),
    },
  });
  cleanups.push(() => front.close());
  const settle = async (ms = 0) => {
    await new Promise((r) => setTimeout(r, ms));
    await new Promise<void>((r) => term.write("", r));
  };
  return {
    front, raw, settle, term,
    press: async (keys: string, ms = 0) => (input.write(keys), settle(ms)),
    resize: async (columns: number, rows: number) => (term.resize(columns, rows), Object.assign(output, { columns, rows }), onResize(), settle()),
    /** Everything in the terminal, including what has scrolled away. */
    all() {
      const b = term.buffer.active;
      return Array.from({ length: b.length }, (_, i) => b.getLine(i)!.translateToString(true)).join("\n").trimEnd();
    },
    visible() {
      const b = term.buffer.active;
      return Array.from({ length: term.rows }, (_, i) => b.getLine(b.viewportY + i)!.translateToString(true, 0, term.cols));
    },
    cursor: () => ({ row: term.buffer.active.cursorY, column: term.buffer.active.cursorX }),
  };
}
const FRAME = 10;
const never = new AbortController().signal;
const ESC = "\x1b";

test("typing, sending, and the status line", async () => {
  const t = start();
  const line = t.front.read(never);
  await t.press("hi 日本");
  const row = t.visible().findIndex((l) => l.startsWith("❯ hi 日本"));
  assert.ok(row >= 0);
  assert.deepEqual(t.cursor(), { row, column: 9 });
  assert.match(t.all(), /\? for shortcuts .*50% context used · test-model/);
  await t.press("\r");
  assert.equal(await line, "hi 日本");
  await t.press(`${ESC}[Z`);
  assert.match(t.all(), /⏸ plan mode on \(shift\+tab to cycle\)/);
  assert.equal(fs.readFileSync(path.join(base, "history.jsonl"), "utf8"), '"hi 日本"\n');
  assert.equal(fs.statSync(path.join(base, "history.jsonl")).mode & 0o777, 0o600);
});

test("streamed text ends up in the terminal exactly once, whatever its length", async () => {
  const t = start();
  t.front.busy({ interrupt() {}, typed() {} });
  const lines = Array.from({ length: 50 }, (_, i) => `line ${i} ${"word ".repeat(i % 20)}end${i}.`);
  for (const chunk of lines.join("\n").match(/[\s\S]{1,7}/g)!) t.front.ui.text(chunk);
  t.front.busy(null);
  await t.settle();
  const all = t.all().replace(/\s+/g, " ");
  for (let i = 0; i < 50; i++) assert.equal(all.split(`end${i}.`).length, 2, `line ${i}`);
  assert.equal(all.split("? for shortcuts").length, 2);
  assert.equal(all.split("esc to interrupt").length, 1);
});

test("menus complete commands and files", async () => {
  const t = start();
  const line = t.front.read(never);
  await t.press("/mod");
  assert.match(t.all(), / {2}\/model +change model\n {2}\/mode +change mode/);
  await t.press(`${ESC}[B\r`);
  assert.equal(await line, "/mode");
  const next = t.front.read(never);
  await t.press("look at @b");
  await t.press("\t");
  await t.press("now\r");
  assert.equal(await next, "look at @src/b.ts now");
});

test("a pasted text is inserted as it is, and never sent or used as an answer", async () => {
  const t = start();
  let sent: string | null | undefined;
  void t.front.read(never).then((l) => (sent = l as string | null));
  await t.press(`${ESC}[200~one\rtwo\r${ESC}[201~`);
  assert.equal(sent, undefined);
  await t.press("\r");
  assert.equal(sent, "one\ntwo");
});

test("approvals ignore keys pressed before the question could be read", async () => {
  const t = start();
  const ask = (canAlways: boolean) => t.front.ui.ask({ tool: "Bash", preview: "npm test", reason: "not approved", canAlways }, never);
  const first = ask(true);
  await t.press("y\r1\r");
  await t.settle(400);
  assert.match(t.all(), /Bash command\n\n {2}npm test\n\n {2}not approved\n\n Do you want to proceed\?\n ❯ 1\. Yes\n {3}2\. Yes, and don't ask again for this exact command\n {3}3\. No/);
  await t.press("3");
  assert.deepEqual(await first, { answer: "no" });

  const risky = ask(false);
  await t.settle(400);
  await t.press("\r"); // Enter alone turns down what can't be approved for good
  assert.deepEqual(await risky, { answer: "no" });

  const typed = ask(true);
  await t.settle(400);
  await t.press("use npm\r");
  assert.deepEqual(await typed, { answer: "no", note: "use npm" });

  const always = ask(true);
  await t.settle(400);
  await t.press("2");
  assert.deepEqual(await always, { answer: "always" });

  const stopped = new AbortController();
  const cut = t.front.ui.ask({ tool: "Bash", preview: "", reason: "r", canAlways: true }, stopped.signal);
  stopped.abort();
  assert.deepEqual(await cut, { answer: "no", note: "interrupted" });
});

test("a half-typed prompt survives a question", async () => {
  const t = start();
  const line = t.front.read(never);
  await t.press("half");
  const answer = t.front.ui.choose({ question: "Which?", options: ["A", "B"] }, never);
  await t.settle(400);
  await t.press("2");
  assert.equal(await answer, "B");
  await t.press(" done\r");
  assert.equal(await line, "half done");
});

test("while the agent works, typing reaches it and Esc interrupts", async () => {
  const t = start();
  const log: string[] = [];
  t.front.busy({ interrupt: () => log.push("stop"), typed: (s) => log.push(s as string) });
  await t.press("use tabs\r");
  await t.press(ESC, 150);
  assert.deepEqual(log, ["use tabs", "stop"]);
  t.front.busy(null);
  await t.press("\x03");
  assert.match(t.all(), /Press Ctrl\+C again to exit/);
  const line = t.front.read(never);
  await t.press("\x03\x03");
  assert.equal(await line, null);
});

test("quitting while a command is still running isn't lost", async () => {
  const t = start();
  await t.press("\x03\x03"); // nothing is waiting for input yet
  assert.equal(await t.front.read(never), null);
});

test("nothing from a tool or model can control the terminal", async () => {
  const t = start();
  const evil = `a${ESC}]0;title\x07b${ESC}[2Jc\rd${ESC}[31m‮e\x9b5n`;
  for (const name of [`T${ESC}[2J`, "Bash", "Edit", "Agent", `mcp__a${ESC}[2J__b`]) {
    const call = { id: evil, name, preview: `${evil}\n1 + ${evil}`, parallel: false, agent: { label: evil, call: undefined } };
    t.front.ui.toolStart(call);
    await t.settle(FRAME);
    t.front.ui.toolEnd(call, true, `Exit code 1.\n${evil}`);
    t.front.ui.toolEnd(call, false, evil);
  }
  t.front.welcome({ model: evil, folder: evil, notes: [evil] });
  t.front.ui.text(`${evil}\n${evil}`);
  t.front.ui.progress(evil);
  t.front.ui.info(evil);
  t.front.ui.todos([{ text: evil, status: "pending" }]);
  for (const tool of [evil, "Edit", "Bash"]) void t.front.ui.ask({ tool, preview: `${evil}\n1 - ${evil}`, reason: evil, canAlways: true, agent: evil }, never);
  await t.settle();
  await t.press("\x0f"); // the full transcript
  await t.press("q");
  const out = t.raw.join("");
  assert.ok(!out.includes("\x1b]0;") && !out.includes("\x1b[2J") && !out.includes("\x9b") && !out.includes("‮") && !out.includes("\x07"));
});

test("full screen scrolls, stays put while reading back, and gives the terminal back", async () => {
  const t = start({ fullscreen: true });
  t.front.print(Array.from({ length: 100 }, (_, i) => `row ${i}`).join("\n"));
  await t.settle();
  assert.ok(t.visible().includes("row 99"));
  await t.press(`${ESC}[5~`);
  assert.ok(!t.visible().includes("row 99"));
  const top = t.visible()[0];
  t.front.print("new text");
  await t.settle();
  assert.equal(t.visible()[0], top);
  await t.press(`${ESC}[<64;1;1M`.repeat(60));
  assert.ok(t.visible().includes("row 0") && t.visible().includes("row 10")); // past the start: a full first page
  await t.press(`${ESC}[<65;1;1M`.repeat(60));
  assert.ok(t.visible().includes("new text"));
  t.front.close();
  await t.settle();
  assert.equal(t.term.buffer.active.type, "normal");
  assert.match(t.raw.join(""), /\x1b\[\?1000l/);
  assert.match(t.all(), /new text/);
});

test("the window can change size", async (t2) => {
  const before = process.env.TERM_PROGRAM;
  process.env.TERM_PROGRAM = "vscode"; // these tests draw into xterm.js
  t2.after(() => (before === undefined ? delete process.env.TERM_PROGRAM : (process.env.TERM_PROGRAM = before)));
  for (const fullscreen of [false, true]) {
    const t = start({ fullscreen });
    t.front.print("some text");
    await t.press("typed");
    for (const [c, r] of [[40, 15], [25, 10], [80, 30]] as const) {
      await t.resize(c, r);
      const visible = t.visible();
      assert.equal(visible.filter((l) => l.startsWith("❯ typed")).length, 1, `${fullscreen} ${c}`);
      assert.ok(visible.every((l) => width(l) <= c));
    }
  }
});

test("shortcuts from the settings", async () => {
  const t = start({ keys: { "ctrl+t": "/mode plan" } });
  const line = t.front.read(never);
  await t.press("\x14");
  assert.equal(await line, "/mode plan");
});

test("a status line command can use colour but not move the cursor", async () => {
  const t = start({ statusLine: `read -r s; printf '\\033[32mHELLO\\033[0m\\033[2J'; case "$s" in *test-model*) printf ' got it';; esac` });
  await t.settle(400);
  assert.match(t.all(), /HELLO.* got it/);
  assert.ok(!t.raw.join("").includes("\x1b[2J"));
});

test("Vim keys in the interface", async () => {
  const t = start({ vim: true });
  const line = t.front.read(never);
  await t.press("one two");
  await t.press(ESC, 150);
  assert.match(t.all(), /-- NORMAL -- /);
  await t.press("0dw\r");
  assert.equal(await line, "two");
});

const call = (id: string, name: string, preview: string, more: Partial<ToolCall> = {}): ToolCall => ({ id, name, preview, parallel: false, ...more });

test("tool calls are summed up, and Ctrl+O shows them in full", async () => {
  const t = start({}, { columns: 60, rows: 30 });
  const done = (c: ToolCall, output: string, ok = true) => (t.front.ui.toolStart(c), t.front.ui.toolEnd(c, ok, output));
  done(call("1", "Read", "a.ts"), "1\tone\n2\tsecret-line");
  done(call("2", "Bash", "npm test"), `Exit code 2.\n${Array.from({ length: 9 }, (_, i) => `out${i}`).join("\n")}`);
  done(call("3", "Edit", "a.ts\n1 - one\n1 + two\n2 + three"), "Edited a.ts (1 replacement).\n[hook] lint failed");
  done(call("4", "Grep", "x in the project"), "No matches.");
  done(call("5", "mcp__docs__search", "{}"), "Error: gone", false);
  await t.settle();
  const all = t.all();
  assert.match(all, /⏺ Read\(a\.ts\)\n {2}⎿ {2}Read 2 lines/);
  assert.match(all, /⏺ Bash\(npm test\)\n {2}⎿ {2}Error: Exit code 2\n {5}out0\n[\s\S]*out3\n {5}… \+5 lines/);
  assert.match(all, /⏺ Update\(a\.ts\)\n {2}⎿ {2}Added 2 lines, removed 1 line\n {5}1 - one *\n {5}1 \+ two *\n {5}2 \+ three *\n {5}\[hook\] lint failed/);
  assert.match(all, /⏺ Search\(x in the project\)\n {2}⎿ {2}Found 0 lines/);
  assert.match(all, /⏺ docs - search \(MCP\)\(\{\}\)\n {2}⎿ {2}Error: gone/);
  assert.doesNotMatch(all, /secret-line|out8/);

  await t.press("\x0f");
  t.front.print("printed meanwhile");
  await t.press(`${ESC}[H`);
  await t.press("g");
  assert.match(t.visible().join("\n"), /secret-line[\s\S]*Full transcript/);
  await t.press("G");
  assert.match(t.visible().join("\n"), /out8/);
  assert.doesNotMatch(t.visible().join("\n"), /printed meanwhile/);
  await t.press("q");
  assert.match(t.all(), /printed meanwhile[\s\S]*\? for shortcuts/);
  assert.equal(t.all().split("⏺ Read(a.ts)").length, 2);
});

test("subagents show what they're doing, then a summary", async () => {
  const t = start();
  t.front.busy({ interrupt() {}, typed() {} });
  const parent = call("p", "Agent", "explore: find callers");
  t.front.ui.toolStart(parent);
  for (const [i, f] of ["a", "b", "c", "d"].entries()) {
    const inner = call(`i${i}`, "Read", f, { agent: { label: "explore 1", call: "p" } });
    t.front.ui.toolStart(inner);
    t.front.ui.toolEnd(inner, true, "x");
  }
  await t.settle();
  assert.match(t.all(), /⏺ Explore\(find callers\)\n {2}⎿ {2}Read\(b\)\n {5}Read\(c\)\n {5}Read\(d\)\n {5}\+1 more tool uses/);
  t.front.ui.toolEnd(parent, true, "report");
  t.front.busy(null);
  await t.settle();
  assert.match(t.all(), /⏺ Explore\(find callers\)\n {2}⎿ {2}Done \(4 tool uses · 0s\)/);
  assert.doesNotMatch(t.all(), /Read\(/);
});

test("an approval that doesn't fit is shown in full above the question", async () => {
  const t = start({}, { columns: 60, rows: 20 });
  const preview = `a.ts\n${Array.from({ length: 60 }, (_, i) => `${String(i + 1).padStart(2)} + line${i}`).join("\n")}`;
  void t.front.ui.ask({ tool: "Write", preview, reason: "changes a file", canAlways: true }, never);
  await t.settle();
  for (let i = 0; i < 60; i++) assert.match(t.all(), new RegExp(`\\+ line${i} *\\n`));
  assert.match(t.all(), /Do you want to make this edit to a\.ts\?/);
});

test("Shift+Tab in an edit approval allows edits from then on, but not for commands", async () => {
  const t = start();
  const ask = (tool: string) => t.front.ui.ask({ tool, preview: "a.ts\n1 + x", reason: "r", canAlways: true }, never);
  const edit = ask("Edit");
  await t.settle(400);
  await t.press(`${ESC}[Z`);
  assert.deepEqual(await edit, { answer: "always" });
  let answered = false;
  void ask("Bash").then(() => (answered = true));
  await t.settle(400);
  await t.press(`${ESC}[Z`);
  assert.equal(answered, false);
});

test("Esc twice rewinds, or clears what was typed", async () => {
  const t = start();
  const line = t.front.read(never);
  await t.press("draft");
  await t.press(ESC, 100);
  assert.match(t.all(), /Press Esc again to clear/);
  await t.press(ESC, 100);
  assert.doesNotMatch(t.all(), /draft/);
  await t.settle(900);
  await t.press(ESC, 100);
  assert.match(t.all(), /Press Esc again to rewind/);
  await t.press(ESC, 100);
  assert.equal(await line, "/rewind");
});

test("long pasted text is folded in the box and sent in full", async () => {
  const t = start();
  const line = t.front.read(never);
  const text = Array.from({ length: 30 }, (_, i) => `row ${i}`).join("\n");
  await t.press(`see ${ESC}[200~${text.replaceAll("\n", "\r")}${ESC}[201~`);
  assert.match(t.all(), /❯ see \[Pasted text #1 \+30 lines\]/);
  await t.press("\r");
  assert.equal(await line, `see ${text}`);
});

test("? lists the shortcuts, and Ctrl+S sets a prompt aside", async () => {
  const t = start();
  const line = t.front.read(never);
  await t.press("?");
  assert.match(t.all(), /double tap esc to rewind/);
  await t.press("long\x13");
  assert.doesNotMatch(t.all(), /double tap|❯ long/);
  await t.press("\x13?\r");
  assert.equal(await line, "long?");
});

test("what was still running when you interrupt is marked", async () => {
  const t = start();
  t.front.busy({ interrupt() {}, typed() {} });
  t.front.ui.toolStart(call("1", "Bash", "sleep 100"));
  t.front.busy(null);
  await t.settle();
  assert.match(t.all(), /⏺ Bash\(sleep 100\)\n {2}⎿ {2}Interrupted/);
});

test("what extensions show is labelled and clean, and their keys run their commands", async () => {
  extras = {
    status: [{ from: "light", text: `ok${ESC}[2J` }], keys: { f2: "/light" },
    panels: [{ from: "light", lines: [{ text: `Allow?${ESC}]0;x\x07 ${"w".repeat(300)}`, style: "error" }] }],
  };
  try {
    const t = start();
    const line = t.front.read(never);
    await t.settle(FRAME);
    const shown = t.all();
    assert.match(shown, /▏light\n\s*▏ Allow\?/);
    assert.match(shown, /light: ok/);
    assert.match(shown, /light: ok\\u001b\[2J/); // shown, not obeyed
    await t.press(`${ESC}OQ`); // F2
    assert.equal(await line, "/light");
  } finally {
    extras = { status: [], panels: [], keys: {} };
  }
});
