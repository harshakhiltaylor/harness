// Going between branches of a conversation, picking up after a crash, and control by other programs.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { Session } from "../src/agent/session.ts";
import { drawTree } from "../src/commands/conversation.ts";
import { rpcFrontend } from "../src/ui/rpc.ts";
import { makeApp } from "./app-setup.ts";
import { mockApi, type Reply } from "./mock-api.ts";
import { cleanups, lastResult, read, root, setup, skip, state, use } from "./setup.ts";

const said = (body: any) => JSON.stringify(body.messages);
const edit = (from: string, to: string) => [use("Read", { path: "a.txt" }), use("Edit", { path: "a.txt", old_text: from, new_text: to }), { text: `made it ${to}` }];
const yes = { answer: { answer: "yes" as const } };

test("going to another branch brings back its conversation and files, also after a restart", async () => {
  const t = await setup([
    ...edit("two", "FIRST"), use("Write", { path: "only-first.txt", content: "1" }), { text: "ok" }, // requests 1 and 2
    ...edit("two", "SECOND"), // request 3, after going back to before 1
    { text: "back" },
  ], yes);
  await t.send("try one");
  await t.send("and a file");
  t.agent.rewind(1, { files: true, conversation: true });
  assert.equal(read("a.txt"), "one\ntwo\n");
  await t.send("try two");
  assert.equal(read("a.txt"), "one\nSECOND\n");

  const lines = drawTree([...t.session.all.values()], 3).map((l) => l.line);
  assert.deepEqual(lines, ["│ ○ try one  (1 file)", "│ ○ and a file  (1 file)", "● try two  (1 file, you are here)"]);

  for (const session of [t.session, null]) {
    const at = session ? t : await setup([{ text: "back" }], { resume: true });
    const { agent } = at;
    assert.deepEqual(agent.go(2, true).sort(), ["restored a.txt", "restored only-first.txt"]);
    assert.equal(read("a.txt"), "one\nFIRST\n");
    assert.match(agent.workspace.diff(), /\+FIRST[\s\S]*only-first/);
    await at.send("go on");
    const sent = said(at.api.requests.at(-1));
    assert.match(sent, /made it FIRST/);
    assert.doesNotMatch(sent, /SECOND/);
    assert.deepEqual(agent.go(1, true), ["removed only-first.txt"]);
    assert.deepEqual(agent.go(3, true), ["restored a.txt"]);
    assert.equal(read("a.txt"), "one\nSECOND\n");
  }
});

test("a file someone else changed is left alone when going to another branch", async () => {
  const t = await setup([...edit("two", "FIRST"), ...edit("two", "SECOND")], yes);
  await t.send("one");
  t.agent.rewind(1, { files: true, conversation: true });
  await t.send("two");
  fs.writeFileSync(path.join(root, "a.txt"), "MINE");
  assert.deepEqual(t.agent.go(1, true), ["kept a.txt: it changed after the agent's edit"]);
  assert.equal(read("a.txt"), "MINE");
});

test("an edit taken back with /undo stays gone, and conversation-only leaves files", async () => {
  const t = await setup([...edit("two", "FIRST"), { text: "hi" }], yes);
  await t.send("one");
  await t.send("two");
  t.agent.undo();
  assert.equal(read("a.txt"), "one\ntwo\n");
  t.agent.go(1, true);
  assert.equal(read("a.txt"), "one\ntwo\n");
  fs.writeFileSync(path.join(root, "a.txt"), "x");
  assert.deepEqual(t.agent.go(2, false), []);
  assert.equal(read("a.txt"), "x");
});

test("/tree can tell the model what was tried, and /name names the conversation", async () => {
  const picks = ["try one", "The same, and tell"];
  const t = await makeApp(["/name parser work", "try one", "try more", "/tree", "what now?"],
    [{ text: "a1" }, { text: "a2" }, { text: "Regexes were too slow." }, { text: "ok" }],
    { setup: (app) => void (app.front.pick = async (_q, items) => items.findIndex((i) => i.includes(picks[0]!) && (picks.shift(), true))) });
  const last = said(t.api.requests.at(-1));
  assert.match(last, /from another branch[^"]*Regexes were too slow[^"]*what now\?/);
  assert.doesNotMatch(last, /try more/);
  assert.equal(Session.list(root, state)[0]!.title, "parser work");
});

test("after a crash, finished results are kept, unknown ones are marked, and the work can go on", async () => {
  const t = await setup([{ text: "ok" }]);
  await t.send("first");
  const s = t.session;
  // What is on disk when the harness is killed while the second of two tools runs.
  const calls = ["r1", "w1"].map((id) => ({ type: "tool_use" as const, id, name: "Read", input: { path: id } }));
  s.append({ type: "prompt", text: "big job" });
  s.append({ type: "add", messages: [{ role: "user", content: "big job" }] });
  s.append({ type: "doing", content: calls });
  s.append({ type: "did", id: "r1", ok: true, output: "RESULT ONE" });
  fs.appendFileSync(s.file, '{"type":"did","id":"w1","ok":tr'); // cut off in the middle of a line

  const opened = Session.open(s.file);
  assert.equal(opened.cutOff, true);
  const results = opened.messages.at(-1)!.content as any[];
  assert.deepEqual(results.map((r) => [r.tool_use_id, r.is_error]), [["r1", false], ["w1", true]]);
  assert.match(results[1].content, /Check before you do it again/);
  assert.deepEqual(Session.open(s.file).messages, opened.messages); // opening it twice adds nothing

  const asked: string[] = [];
  const app = await makeApp(["/resume"], [{ text: "finished" }], { setup: (a) => void (a.front.pick = async (q) => (asked.push(q), 0)) });
  assert.match(asked[1]!, /stopped in the middle of "big job"/);
  assert.match(said(app.api.requests[0]), /RESULT ONE[\s\S]*Go on with the last request/);
  assert.equal(Session.open(s.file).cutOff, false);
});

test("a request that ended or was interrupted isn't taken for a crash", async () => {
  const t = await setup([use("Read", { path: "a.txt" }), { text: "late", delay: 5000 }]);
  const stop = new AbortController();
  setTimeout(() => stop.abort(), 200);
  await t.agent.send("x", stop.signal);
  assert.equal(Session.open(t.session.file).cutOff, false);
});

test("killing the real program in the middle of a command loses nothing", { skip }, async () => {
  const api = await mockApi([use("Bash", { command: "touch started; sleep 20" })]);
  cleanups.push(api.close);
  const child = spawn("node", [path.resolve("src/cli.ts"), "-p", "run it", "-a", "Bash(touch *)", "-a", "Bash(sleep *)"], {
    cwd: root, stdio: "ignore", env: { ...process.env, HARNESS_HOME: state, ANTHROPIC_API_KEY: "test", ANTHROPIC_BASE_URL: api.url },
  });
  for (let i = 0; i < 100 && !fs.existsSync(path.join(root, "started")); i++) await new Promise((r) => setTimeout(r, 50));
  assert.ok(fs.existsSync(path.join(root, "started")));
  child.kill("SIGTERM");
  await new Promise((r) => child.on("close", r));
  const session = Session.latest(root, state)!;
  assert.equal(session.cutOff, true);
  assert.match((session.messages.at(-1)!.content as any[])[0].content, /result is unknown/);
});

test("what extensions show goes to the other program, when it changes", () => {
  const events: any[] = [];
  const extras = { status: [{ from: "a", text: "1" }], panels: [], keys: { f2: "/x" } };
  const input = new PassThrough();
  const front = rpcFrontend({ status: () => ({}), extras: () => extras } as any, input, (l) => void events.push(JSON.parse(l)));
  front.refresh(true);
  front.refresh(true);
  extras.status = [];
  front.refresh();
  front.close();
  assert.deepEqual(events.filter((e) => e.type === "extensions").map((e) => e.status.length), [1, 0]);
});

/** Runs --rpc for real. `react` gets each event and a way to reply. */
async function rpc(script: (Reply | ((body: any) => Reply))[], react: (event: any, send: (message: object | string) => void, end: () => void) => void) {
  const api = await mockApi(script);
  cleanups.push(api.close);
  const child = spawn("node", [path.resolve("src/cli.ts"), "--rpc"], {
    cwd: root, env: { ...process.env, HARNESS_HOME: state, ANTHROPIC_API_KEY: "test", ANTHROPIC_BASE_URL: api.url },
  });
  const events: any[] = [];
  let rest = "";
  child.stdout.on("data", (d) => {
    const lines = (rest + d).split("\n");
    rest = lines.pop()!;
    for (const line of lines) {
      events.push(JSON.parse(line)); // everything on stdout has to be JSON
      react(events.at(-1), (m) => child.stdin.write(`${typeof m === "string" ? m : JSON.stringify(m)}\n`), () => child.stdin.end());
    }
  });
  const code = await new Promise((r) => child.on("close", r));
  return { events, code, api };
}

test("another program can send requests, answer questions and use commands", async () => {
  let idles = 0;
  const r = await rpc([use("Write", { path: "b.txt", content: "x" }), use("Write", { path: "c.txt", content: "x" }), { text: "done" }, { text: "just text" }], (e, send, end) => {
    if (e.type === "ask") send({ type: "answer", id: e.id, value: e.preview.includes("b.txt") ? "yes" : "maybe" });
    if (e.type !== "idle") return;
    idles++;
    if (idles === 1) return send({ type: "prompt", text: "write" });
    if (idles === 2) return send({ type: "command", text: "/diff" });
    if (idles === 3) return send({ type: "prompt", text: "/exit isn't a command here" });
    send("nonsense");
    send({ type: "answer", id: 99, value: "yes" });
    send({ type: "command", text: "!touch pwned" });
    send({ type: "status" });
    setTimeout(end, 300);
  });
  assert.equal(r.code, 0);
  assert.deepEqual([read("b.txt"), fs.existsSync(path.join(root, "c.txt"))], ["x", false]); // "maybe" isn't a yes
  assert.match(r.events.find((e) => e.type === "output").text, /b\.txt/);
  assert.match(said(r.api.requests.at(-1)), /\/exit isn't a command here/);
  assert.equal(r.events.filter((e) => e.type === "error").length, 3);
  assert.equal(r.events.at(-1).type === "status" && r.events.at(-1).mode, "default");
  assert.equal(fs.existsSync(path.join(root, "pwned")), false);
});

test("when the other program goes away, open questions are refused and the harness quits", async () => {
  const r = await rpc([use("Write", { path: "b.txt", content: "x" }), { text: "done" }], (e, send, end) => {
    if (e.type === "idle") send({ type: "prompt", text: "write" });
    if (e.type === "ask") end();
  });
  assert.equal(r.code, 0);
  assert.equal(fs.existsSync(path.join(root, "b.txt")), false);
});

test("a prompt sent while the model works reaches it as text, even if it looks like a command", async () => {
  const input = new PassThrough();
  const events: any[] = [];
  const front = rpcFrontend({ status: () => ({}), extras: () => ({ status: [], panels: [], keys: {} }) } as any, input, (l) => void events.push(JSON.parse(l)));
  const typed: unknown[] = [];
  front.busy({ interrupt: () => typed.push("stop"), typed: (l) => typed.push(l) });
  input.write('{"type":"prompt","text":"!rm x"}\n{"type":"interrupt"}\n');
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(typed, [{ request: "!rm x" }, "stop"]);
  const question = front.pick("Which?", ["a"]);
  await new Promise((r) => setTimeout(r, 10));
  input.write('{"type":"answer","id":1,"value":7}\n');
  assert.equal(await question, null);
});

test("the example client works", async () => {
  const api = await mockApi([{ ...use("Write", { path: "b.txt", content: "x" }), text: "Let me see." }, { text: "It adds numbers." }]);
  cleanups.push(api.close);
  const child = spawn("node", [path.resolve("examples/rpc/client.mjs"), "what is this?"], {
    cwd: root, env: { ...process.env, HARNESS: `node ${path.resolve("src/cli.ts")}`, HARNESS_HOME: state, ANTHROPIC_API_KEY: "test", ANTHROPIC_BASE_URL: api.url },
  });
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  assert.equal(await new Promise((r) => child.on("close", r)), 0);
  assert.equal(out, "It adds numbers.\n");
  assert.match(lastResult(api.requests[1]).content, /only look/);
});
