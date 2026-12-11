import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { type AppParts, makeApp } from "./app-setup.ts";
import { mockApi, type Reply } from "./mock-api.ts";
import { base, cleanups, read, root, state, use } from "./setup.ts";

/** Runs the real command line against a simulated model. */
async function cli(args: string[], script: Reply[] = [], input?: string) {
  const api = await mockApi(script);
  cleanups.push(api.close);
  const child = spawn("node", [path.resolve("src/cli.ts"), ...args], {
    cwd: root, env: { ...process.env, HARNESS_HOME: state, ANTHROPIC_API_KEY: "test", ANTHROPIC_BASE_URL: api.url },
  });
  child.stdin.end(input ?? "");
  let out = "", err = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (err += d));
  const code = await new Promise<number | null>((r) => child.on("close", r));
  return { out, err, code, api };
}

test("--output json gives one result, with piped text in the request", async () => {
  const r = await cli(["-p", "sum up", "-o", "json"], [use("Read", { path: "a.txt" }), { text: "Short." }], "PIPED TEXT");
  const result = JSON.parse(r.out);
  assert.deepEqual([r.code, result.ok, result.answer, result.type], [0, true, "Short.", "result"]);
  assert.ok(result.costUsd > 0);
  assert.match(JSON.stringify(r.api.requests[0].messages), /sum up\\n\\n<input>\\nPIPED TEXT/);
});

test("--output stream-json gives one event a line", async () => {
  const r = await cli(["-p", "go", "-o", "stream-json"], [use("Read", { path: "a.txt" }), { text: "Done." }]);
  const events = r.out.trim().split("\n").map((l) => JSON.parse(l));
  const types = events.map((e) => e.type);
  assert.deepEqual([types.includes("tool_start"), types.includes("tool_end"), types.at(-1)], [true, true, "result"]);
  assert.equal(events.filter((e) => e.type === "text").map((e) => e.text).join(""), "Done.");
});

test("--allow permits exactly what it names", async () => {
  const write = (file: string) => ({ name: "Write", input: { path: file, content: "x" } });
  await cli(["-p", "go", "-a", "Edit(ok/**)"], [{ tools: [write("ok/a"), write("other")] }, { text: "ok" }]);
  assert.equal(fs.existsSync(path.join(root, "ok/a")), true);
  assert.equal(fs.existsSync(path.join(root, "other")), false);
  const bad = await cli(["-p", "go", "-a", "everything please"]);
  assert.equal(bad.code, 1);
  assert.match(bad.err, /isn't a rule/);
});

test("wrong options and a missing terminal are explained", async () => {
  assert.match((await cli([])).err, /No terminal/);
  assert.match((await cli(["-p", "x", "-o", "xml"])).err, /--output takes/);
  assert.match((await cli(["-p", "x", "-m", "yolo"])).err, /Unknown mode/);
  assert.match((await cli(["plugin", "list"])).out, /No plugins installed/);
});

test("installing a plugin needs someone to confirm it", async () => {
  const dir = path.join(base, "p");
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "plugin.json"), JSON.stringify({ name: "kit", hooks: { stop: [{ command: "touch /tmp/x" }] } }));
  const r = await cli(["plugin", "install", dir], [], "y\n");
  assert.equal(r.code, 1);
  assert.match(r.out, /Runs on stop: touch \/tmp\/x[\s\S]*outside the sandbox/);
  assert.equal(fs.existsSync(path.join(state, "plugins/kit")), false);
});

const chat = (lines: string[], script: ConstructorParameters<typeof Object>[0], more: Partial<AppParts> = {}) => makeApp(lines, script as Reply[], more);

test("commands", async () => {
  const t = await chat(
    ["/mode plan", "/mode nope", "/effort low", "/loop 5m look", "/jobs", "/loop stop", "/loop soon x", "/nope", "/constructor", "/memory", "/help", "/exit"],
    [],
  );
  const out = t.out();
  for (const part of [/Mode: plan/, /Unknown mode "nope"/, /Effort: low/, /Every 5 minutes/, /scheduled .*look/, /Nothing is scheduled any more/, /Use \/loop 5m/, /Unknown command \/nope/, /Unknown command \/constructor/, /No notes/, /\/rewind/]) assert.match(out, part);
});

test("a command the user runs is shown to the agent with the next request", async () => {
  const t = await chat(["!echo made-by-user; ls", "what did I run?"], [{ text: "echo" }]);
  assert.match(t.out(), /made-by-user\na\.txt/);
  assert.match(JSON.stringify(t.api.requests[0].messages), /The user ran this command themselves:\\n\$ echo made-by-user/);
});

test("what's typed too late for the model becomes the next request", async () => {
  const t = await chat(["first"], [{ text: "one" }, { text: "two" }], { onDone: (app, n) => n === 1 && app.agent.steer("late thought") });
  assert.equal(t.api.requests.length, 2);
  assert.match(JSON.stringify(t.api.requests[1].messages.at(-1)), /late thought/);
});

test("commands typed while the agent works run afterwards", async () => {
  const t = await chat(["first"], [{ text: "one" }], { during: (typed) => typed("/mode plan") });
  assert.equal(t.app.agent.mode, "plan");
});

test("/branch leaves the original conversation alone", async () => {
  const t = await chat(["first", "/branch", "second"], [{ text: "one" }, { text: "two" }]);
  const files = fs.readdirSync(path.dirname(t.session.file)).filter((f) => f.endsWith(".jsonl") && !f.includes("audit"));
  const texts = files.map((f) => fs.readFileSync(path.join(path.dirname(t.session.file), f), "utf8"));
  assert.equal(texts.filter((x) => x.includes("first")).length, 2);
  assert.equal(texts.filter((x) => x.includes("second")).length, 1);
  assert.doesNotMatch(fs.readFileSync(t.session.file, "utf8"), /second/);
  assert.equal(t.api.requests[1].messages.length, 3);
});

test("shortcut: Shift+Tab goes round the modes", async () => {
  const t = await chat([], []);
  const seen = [0, 1, 2, 3].map(() => (t.app.nextMode(), t.app.agent.mode));
  assert.deepEqual(seen, ["acceptEdits", "plan", "auto", "default"]);
  assert.equal(read("a.txt"), "one\ntwo\n");
});

test("conversations and MCP servers can be listed from the command line", async () => {
  assert.match((await cli(["sessions"])).out, /no conversations/);
  await cli(["-p", "count\nthe lines"], [{ text: "Two." }]);
  assert.match((await cli(["sessions"])).out, /count the lines\n$/);
  const [one] = JSON.parse((await cli(["sessions", "--json"])).out);
  assert.equal(one.title, "count\nthe lines");
  assert.ok(one.file.endsWith(`${one.id}.jsonl`) && fs.existsSync(one.file));

  fs.writeFileSync(path.join(state, "settings.json"), JSON.stringify({ mcpServers: { far: { url: "https://example.com/mcp" }, near: { command: "x" } } }));
  assert.equal((await cli(["mcp"])).out, "far  https://example.com/mcp\nnear  program x\n");
  assert.match((await cli(["mcp", "login", "near"])).err, /nothing to sign in to/);
  assert.match((await cli(["mcp", "login", "other"])).err, /no MCP server "other"/);
  assert.match((await cli(["mcp", "logout", "far"])).out, /weren't signed in/);
  assert.equal((await cli(["mcp", "login"])).code, 1);
  assert.match((await cli(["--json", "-p", "x"])).err, /harness sessions/);
});
