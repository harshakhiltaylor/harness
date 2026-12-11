// Keeps the documentation in step with the code.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { HOOK_EVENTS, loadSettings } from "../src/config/settings.ts";
import { loadSkills, loadStyles } from "../src/extensions/skills.ts";
import { loadWorkflows } from "../src/extensions/workflows.ts";
import { Schedule } from "../src/agent/schedule.ts";
import { LanguageServers } from "../src/tools/code/lsp.ts";
import { WEB_FETCH } from "../src/tools/web/fetch.ts";
import { makeApp } from "./app-setup.ts";
import { cleanups, lastResult, root, setup, skip, state } from "./setup.ts";

const pages = ["README.md", ...fs.readdirSync("docs").map((f) => `docs/${f}`)].map((file) => ({ file, text: fs.readFileSync(file, "utf8") }));
const page = (name: string) => pages.find((p) => p.file === `docs/${name}.md`)!.text;
const anchor = (heading: string) => heading.toLowerCase().replace(/[^\w\s-]/g, "").trim().replace(/\s/g, "-");

test("links lead somewhere", () => {
  for (const { file, text } of pages) {
    for (const [, target] of text.matchAll(/\]\((?!https?:)([^)]+)\)/g)) {
      const [name, hash] = target!.split("#");
      const to = name ? path.join(path.dirname(file), name) : file;
      assert.ok(fs.existsSync(to), `${file}: ${target}`);
      const headings = [...fs.readFileSync(to, "utf8").matchAll(/^#+ (.+)$/gm)].map((m) => anchor(m[1]!));
      if (hash) assert.ok(headings.includes(hash), `${file}: ${target}`);
    }
  }
});

test("files named in the docs exist", () => {
  for (const { file, text } of pages) {
    for (const [, name] of text.matchAll(/`((?:src|test)\/[\w/.-]+)`/g)) if (!/^src\/app\.ts$/.test(name!)) assert.ok(fs.existsSync(name!), `${file}: ${name}`);
  }
  for (const dir of fs.readdirSync("src", { recursive: true, withFileTypes: true }).filter((d) => d.isDirectory())) assert.ok(page("architecture").includes(`${dir.name}/`), dir.name);
});

test("settings in the docs are valid, and all settings are there", () => {
  fs.mkdirSync(state);
  let checked = 0;
  for (const { file, text } of pages) {
    for (const [, json] of text.matchAll(/```json\n([\s\S]*?)```/g)) {
      const value = JSON.parse(json!);
      if (value.type === "result" || value.description || value.prompt) continue; // output, a plugin, and a task
      fs.writeFileSync(path.join(state, "settings.json"), json!);
      assert.doesNotThrow(() => loadSettings(root, state), file);
      checked++;
    }
  }
  assert.ok(checked >= 6);
  fs.writeFileSync(path.join(state, "settings.json"), "{}");
  const source = fs.readFileSync("src/config/settings.ts", "utf8");
  const schema = source.slice(source.indexOf("const Settings = z.strictObject({"), source.indexOf("export type Settings"));
  const names = [...schema.matchAll(/^ {2,4}(\w+):/gm)].map((m) => m[1]!).filter((n) => n !== "ui");
  assert.ok(names.length > 20);
  for (const name of names) assert.match(page("settings"), new RegExp(`^\\| \`${name}\``, "m"), name);
  const defaults = loadSettings(root, state) as unknown as Record<string, unknown>;
  for (const [, name, value] of page("settings").matchAll(/^\| `(\w+)` \| `([^`]+)` \|/gm)) {
    const actual = defaults[name!] ?? (defaults.ui as Record<string, unknown>)[name!];
    assert.equal(String(actual), value, name);
  }
});

test("every command, skill, style and hook is in the docs", async () => {
  const { app } = await makeApp([], [], {});
  const named = new Set([...page("commands").matchAll(/`\/([\w-]+)/g)].map((m) => m[1]!));
  const real = [...Object.keys(app.commandTable), ...loadSkills(root, state).keys(), ...loadWorkflows(root, state).keys()];
  for (const name of real) assert.ok(named.has(name), `/${name} isn't documented`);
  for (const name of named) assert.ok(real.includes(name), `/${name} doesn't exist`);
  for (const name of loadStyles(state).keys()) assert.ok(page("extending").includes(`| \`${name}\` |`), name);
  for (const name of HOOK_EVENTS) assert.ok(page("extending").includes(`| \`${name}\` |`), name);
});

test("every tool is in the docs", async () => {
  const lsp = new LanguageServers(root, {});
  cleanups.push(() => lsp.close());
  const { agent } = await setup([{ text: "" }], { extra: { schedule: new Schedule(), lsp } });
  const first = [...page("tools").matchAll(/^\| (`\w+`(?:, `\w+`)*) \|/gm)].flatMap((m) => m[1]!.replace(/`/g, "").split(", "));
  for (const name of [...agent.toolNames(), WEB_FETCH.name]) assert.ok(first.includes(name), name);
  const extra = ["WebFetch", "WebSearch", "FindTools", "UseTool", "Answer", "Consult"];
  for (const name of first) assert.ok(agent.toolNames().includes(name) || extra.includes(name), `${name} doesn't exist`);
});

test("every command-line option is in the docs", () => {
  const all = pages.map((p) => p.text).join("\n");
  const usage = /const USAGE = `([\s\S]*?)`;/.exec(fs.readFileSync("src/cli.ts", "utf8"))![1]!;
  const options = [...usage.matchAll(/--([a-z-]+)/g)].map((m) => m[1]!);
  for (const name of new Set(options)) if (!["print", "help"].includes(name)) assert.ok(all.includes(`--${name}`), name);
  for (const [, name] of all.matchAll(/harness [^\n`]*?--([a-z-]+)/g)) assert.ok(options.includes(name!), `--${name}`);
});

test("the example extension and workflow in the docs work", { skip }, async () => {
  const text = page("orchestration");
  fs.mkdirSync(path.join(state, "extensions"), { recursive: true });
  fs.mkdirSync(path.join(state, "workflows"));
  fs.writeFileSync(path.join(state, "extensions/example.ts"), /```ts\n([\s\S]*?)```/.exec(text)![1]!);
  fs.writeFileSync(path.join(state, "workflows/untested.js"), /```js\n([\s\S]*?)```/.exec(text)![1]!);
  fs.mkdirSync(path.join(root, "src"));
  fs.writeFileSync(path.join(root, "src/x.ts"), "export const f = 1;\n");
  const t = await makeApp(["/extensions", "/untested", "go"], [
    { tools: [{ name: "Answer", input: { missing: ["f"] } }] }, { text: "done" },
    { tools: [{ name: "count_lines", input: { path: "a.txt" } }] }, { tools: [{ name: "Bash", input: { command: "git push --force", network: "none" } }] }, { text: "ok" },
  ], {});
  assert.match(t.out(), /example {2}tool count_lines, \/standup, on preToolUse/);
  assert.match(JSON.stringify(t.api.requests[2].messages), /ran the workflow \/untested[^"]*Its result:\\nf\b/);
  assert.match(lastResult(t.api.requests[3]).content, /^\d$/);
  assert.match(lastResult(t.api.requests[4]).content, /Refused: No forced pushes here/);
});
