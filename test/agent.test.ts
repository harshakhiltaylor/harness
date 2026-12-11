import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { Session } from "../src/agent/session.ts";
import type { Answer } from "../src/agent/types.ts";
import { connectMcp } from "../src/extensions/mcp.ts";
import { loadSkills, parseSkill } from "../src/extensions/skills.ts";
import { LocalModel } from "../src/models/local.ts";
import { mockApi } from "./mock-api.ts";
import { mockLocal } from "./mock-local.ts";
import { base, cleanups, hooks, lastResult, read, root, setup, skip, state, use } from "./setup.ts";

test("reads, edits with approval, finishes, and can undo", async () => {
  const t = await setup(
    [use("Read", { path: "a.txt" }), use("Edit", { path: "a.txt", old_text: "two", new_text: "2" }), { text: "Done." }],
    { answer: { answer: "yes" } },
  );
  await t.send("change two to 2");
  assert.equal(read("a.txt"), "one\n2\n");
  assert.equal(t.log.text, "Done.");
  assert.equal(t.log.asked.length, 1);
  assert.match(t.log.asked[0]!.preview, /^a\.txt\n1   one\n2 - two\n2 \+ 2$/);
  assert.equal(lastResult(t.api.requests[1]).content, "1\tone\n2\ttwo\n3\t");

  // Each request must extend the one before it, or prompt caching stops working.
  const [first, second, third] = t.api.requests.map((r) => JSON.stringify(r.messages).slice(0, -1));
  assert.ok(second!.startsWith(first!) && third!.startsWith(second!));
  assert.equal(t.api.requests[0].system, t.api.requests[2].system);

  assert.deepEqual(t.agent.undo(), ["restored a.txt"]);
  assert.equal(read("a.txt"), "one\ntwo\n");
});

test("undo leaves later changes by the user alone", async () => {
  const t = await setup([use("Write", { path: "new.txt", content: "agent" }), { text: "ok" }], { answer: { answer: "yes" } });
  await t.send("x");
  fs.writeFileSync(path.join(root, "new.txt"), "mine");
  assert.match(t.agent.undo()[0]!, /^kept/);
  assert.equal(read("new.txt"), "mine");
});

test("a refused edit changes nothing and the model hears why", async () => {
  const t = await setup([use("Write", { path: "b.txt", content: "x" }), { text: "ok" }], { answer: { answer: "no", note: "use c.txt" } });
  await t.send("x");
  assert.equal(fs.existsSync(path.join(root, "b.txt")), false);
  assert.deepEqual([lastResult(t.api.requests[1]).is_error, lastResult(t.api.requests[1]).content], [true, "Refused: the user said: use c.txt"]);
});

test("secrets never reach the API, by file tool, search or shell", { skip }, async () => {
  fs.writeFileSync(path.join(root, ".env"), "PASSWORD=hunter2\n");
  fs.writeFileSync(path.join(root, "log.txt"), `token ${"ghp_"}${"a1B2".repeat(9)}\n`);
  const t = await setup([
    { tools: [
      { name: "Read", input: { path: ".env" } },
      { name: "Grep", input: { pattern: "PASS|token" } },
      { name: "Bash", input: { command: "cat .env" } },
      { name: "Bash", input: { command: "cat log.txt" } },
      { name: "Read", input: { path: "log.txt" } },
    ] },
    { text: "ok" },
  ], { answer: { answer: "yes" } });
  await t.send("x");
  const sent = JSON.stringify(t.api.requests);
  assert.doesNotMatch(sent, /hunter2|ghp_a1B2/);
  assert.equal(t.api.requests[1].messages.at(-1).content.length, 5);
  assert.match(sent, /REDACTED CREDENTIAL/);
  assert.doesNotMatch(fs.readFileSync(t.session.file, "utf8"), /hunter2|ghp_a1B2/);
});

test("hidden credentials can't be overwritten by their marker", async () => {
  const key = `key ${"ghp_"}${"a1B2".repeat(9)}\n`;
  fs.writeFileSync(path.join(root, "k.txt"), key);
  const t = await setup(
    [use("Read", { path: "k.txt" }), use("Write", { path: "k.txt", content: "key [REDACTED CREDENTIAL]\nmore\n" }), { text: "ok" }],
    { answer: { answer: "yes" } },
  );
  await t.send("x");
  assert.equal(read("k.txt"), key);
});

test("files must be read, and unchanged since, before an edit", async () => {
  const edit = use("Edit", { path: "a.txt", old_text: "two", new_text: "2" });
  const t = await setup([
    edit,
    use("Read", { path: "a.txt" }),
    () => (fs.writeFileSync(path.join(root, "a.txt"), "two changed\n"), edit),
    { text: "ok" },
  ], { answer: { answer: "yes" } });
  await t.send("x");
  assert.match(lastResult(t.api.requests[1]).content, /read the file before/);
  assert.match(lastResult(t.api.requests[3]).content, /changed since you read it/);
  assert.equal(read("a.txt"), "two changed\n");
});

test("a folder swapped for a link during approval doesn't let a write escape", async () => {
  const outside = path.join(base, "outside");
  fs.mkdirSync(outside);
  fs.mkdirSync(path.join(root, "dir"));
  const t = await setup([use("Write", { path: "dir/x.txt", content: "x" }), { text: "ok" }]);
  (t.agent as any).ui.ask = async () => {
    fs.rmdirSync(path.join(root, "dir"));
    fs.symlinkSync(outside, path.join(root, "dir"));
    return { answer: "yes" };
  };
  await t.send("x");
  assert.deepEqual(fs.readdirSync(outside), []);
});

test("'always' covers the exact command only", { skip }, async () => {
  const t = await setup([
    use("Bash", { command: "touch x1" }), use("Bash", { command: "touch x1" }), use("Bash", { command: "touch x2" }), { text: "ok" },
  ], { answer: { answer: "always" } });
  await t.send("x");
  assert.deepEqual(t.log.asked.map((q) => q.preview), ["touch x1", "touch x2"]);
});

test("stops at the budget, the step limit, and on repeated failure", async () => {
  const pricey = await setup([{ ...use("Read", { path: "a.txt" }), outputTokens: 100_000 }], { settings: { maxCostUsd: 1 } });
  await assert.rejects(pricey.send("x"), /budget/);
  assert.equal(pricey.api.requests.length, 1);

  const long = await setup([use("Read", { path: "a.txt" })], { settings: { maxTurns: 4 } });
  await long.send("x");
  assert.equal(long.api.requests.length, 4);
  assert.match(long.log.info.at(-1)!, /limit of 4 steps/);

  const stuck = await setup([use("Read", { path: "missing.txt" })]);
  await stuck.send("x");
  assert.equal(stuck.api.requests.length, 3);
  assert.match(stuck.log.info.at(-1)!, /failed three times/);
});

test("a tool call cut off by the length limit is not run", async () => {
  const t = await setup([{ ...use("Write", { path: "half.txt", content: "par" }), stop: "max_tokens" }, { text: "ok" }], { answer: { answer: "yes" } });
  await t.send("x");
  assert.equal(fs.existsSync(path.join(root, "half.txt")), false);
});

test("a declined request is rolled back", async () => {
  const t = await setup([{ text: "hi" }, { stop: "refusal", ...use("Write", { path: "r.txt", content: "x" }), }, { text: "fine" }], { answer: { answer: "yes" } });
  await t.send("one");
  await t.send("two");
  await t.send("three");
  assert.equal(fs.existsSync(path.join(root, "r.txt")), false);
  assert.doesNotMatch(JSON.stringify(t.api.requests[2].messages), /two/);
});

test("malformed tool input gets an error, not a run", async () => {
  const t = await setup([
    { tools: [{ name: "Write", input: { path: "x" } }, { name: "Nope", input: {} }, { name: "Glob", input: { pattern: "../*" } }] }, { text: "ok" },
  ]);
  await t.send("x");
  assert.ok(t.api.requests[1].messages.at(-1).content.every((r: any) => r.is_error));
});

test("summarizes when full, keeps project instructions, and requires a fresh read", async () => {
  fs.writeFileSync(path.join(root, "AGENTS.md"), "Use tabs.");
  const t = await setup([
    { ...use("Read", { path: "a.txt" }), inputTokens: 200_000 },
    { text: "SUMMARY" },
    use("Edit", { path: "a.txt", old_text: "two", new_text: "2" }),
    { text: "ok" },
  ], { answer: { answer: "yes" } });
  await t.send("x");
  assert.equal(t.api.requests[1].tool_choice.type, "none");
  const [first, ...latest] = t.api.requests[2].messages;
  assert.match(first.content, /Use tabs\.[\s\S]*SUMMARY/);
  assert.deepEqual(latest.map((m: any) => m.content[0].type), ["tool_use", "tool_result"]); // the latest step stays as it was
  assert.match(lastResult(t.api.requests[3]).content, /read the file before/);
});

test("project instructions can't be a link to a private file", async () => {
  fs.writeFileSync(path.join(base, "private.txt"), "PRIVATE");
  fs.symlinkSync(path.join(base, "private.txt"), path.join(root, "AGENTS.md"));
  const t = await setup([{ text: "ok" }]);
  await t.send("x");
  assert.doesNotMatch(JSON.stringify(t.api.requests), /PRIVATE/);
});

test("a resumed conversation continues exactly where it was", async () => {
  const first = await setup([use("Read", { path: "a.txt" }), { text: "ok" }]);
  await first.send("one");
  const second = await setup([{ text: "ok" }], { resume: true });
  await second.send("two");
  const before = first.api.requests.at(-1), after = second.api.requests[0];
  assert.equal(after.system, before.system);
  assert.deepEqual(after.messages.slice(0, before.messages.length), before.messages);
  assert.equal(fs.statSync(first.session.file).mode & 0o777, 0o600);
});

test("a hook can block a call, and a broken hook blocks too", async () => {
  for (const hook of ["cat > /dev/null; echo not today >&2; exit 2", "/does/not/exist"]) {
    const t = await setup([use("Read", { path: "a.txt" }), { text: "ok" }], { settings: hooks({ preToolUse: [hook] }) });
    await t.send("x");
    assert.equal(lastResult(t.api.requests[1]).is_error, true);
  }
  const t = await setup([use("Read", { path: "a.txt" }), { text: "ok" }], { settings: hooks({ preToolUse: ["grep -q a.txt"] }) });
  await t.send("x");
  assert.equal(lastResult(t.api.requests[1]).is_error, false);
});

test("interrupting stops a running command and leaves a usable conversation", { skip }, async () => {
  const t = await setup([use("Bash", { command: "sleep 20" }), { text: "ok" }], { answer: { answer: "yes" } });
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 400);
  const started = Date.now();
  await t.agent.send("x", controller.signal);
  assert.ok(Date.now() - started < 5000);
  await t.send("again");
  assert.deepEqual(t.api.requests[1].messages.map((m: any) => m.role), ["user", "assistant", "user", "user"]);
});

test("every decision is in the audit log", async () => {
  const t = await setup([{ tools: [{ name: "Read", input: { path: "a.txt" } }, { name: "Read", input: { path: "~/.ssh/id_rsa" } }] }, { text: "ok" }]);
  await t.send("x");
  const entries = fs.readFileSync(t.session.auditFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(entries.map((e) => [e.tool, e.allowed, e.by]).sort(), [["Read", false, "policy"], ["Read", true, "policy"]]);
});

test("the command line refuses anything needing approval in --print mode", async () => {
  const api = await mockApi([use("Write", { path: "b.txt", content: "x" }), { text: "Could not write." }]);
  cleanups.push(api.close);
  const out = await new Promise<string>((resolve, reject) =>
    execFile("node", [path.resolve("src/cli.ts"), "-p", "make b.txt"], {
      cwd: root, env: { ...process.env, HARNESS_HOME: state, ANTHROPIC_API_KEY: "test", ANTHROPIC_BASE_URL: api.url },
    }, (err, stdout) => (err ? reject(err) : resolve(stdout))),
  );
  assert.match(out, /Could not write\./);
  assert.equal(fs.existsSync(path.join(root, "b.txt")), false);
});

const spawnAgent = (type: string, prompt = "look around") => use("Agent", { type, description: "d", prompt });

test("a subagent works in its own context and reports back", async () => {
  const t = await setup([
    spawnAgent("explore"), use("Read", { path: "a.txt" }), { text: "a.txt has two lines" }, { text: "ok" },
  ]);
  await t.send("main request");
  const [, child, , parent] = t.api.requests;
  assert.deepEqual(child.messages, [{ role: "user", content: child.messages[0].content }]);
  assert.match(child.messages[0].content, /look around/);
  assert.doesNotMatch(JSON.stringify(child.messages), /main request/);
  assert.match(lastResult(parent).content, /^a.txt has two lines\n\n\[harness\] This was subagent 1\.$/);
  assert.equal(parent.messages.length, 3);
  assert.deepEqual(child.tools.map((x: any) => x.name), ["Read", "Glob", "Grep", "Bash", "CodeMap", "CodeSearch"]);
  assert.doesNotMatch(fs.readFileSync(t.session.file, "utf8"), /1\\tone/);
});

test("an explore subagent can't change anything, whatever the rules allow", async () => {
  const settings = { permissions: { allow: ["Bash", "Edit"], ask: [], deny: [] } };
  const t = await setup([
    spawnAgent("explore"),
    { tools: [{ name: "Bash", input: { command: "touch x" } }, { name: "Write", input: { path: "y", content: "" } }] },
    { text: "done" }, { text: "ok" },
  ], { settings, answer: { answer: "yes" } });
  await t.send("x");
  assert.deepEqual(fs.readdirSync(root), ["a.txt"]);
  assert.equal(t.agent.mode, "default");
});

test("'always' for edits given to a subagent lasts after it", async () => {
  const t = await setup([spawnAgent("general"), use("Write", { path: "b", content: "" }), { text: "done" }, { text: "ok" }], { answer: { answer: "always" } });
  await t.send("x");
  assert.equal(t.agent.mode, "acceptEdits");
});

test("a general subagent asks like the main agent, can't nest, and /undo covers it", async () => {
  const t = await setup([
    spawnAgent("general"), spawnAgent("general"), use("Write", { path: "new.txt", content: "x" }), { text: "done" }, { text: "ok" },
  ], { answer: { answer: "yes" } });
  await t.send("x");
  assert.match(lastResult(t.api.requests[2]).content, /no tool named Agent/);
  assert.deepEqual(t.log.asked.map((q) => [q.agent, q.tool]), [["general 1", "Write"]]);
  assert.deepEqual(t.agent.undo(), ["removed new.txt"]);
});

test("subagents spend from the same budget", async () => {
  const t = await setup([spawnAgent("explore"), { ...use("Read", { path: "a.txt" }), outputTokens: 100_000 }], { settings: { maxCostUsd: 1 } });
  await assert.rejects(t.send("x"), /budget/);
  assert.equal(t.api.requests.length, 2);
});

test("background jobs can be read and stopped, and still need approval", { skip }, async () => {
  const command = "echo up; sleep 30";
  const t = await setup([
    use("Bash", { command, background: true }), use("Job", { id: 1, action: "stop" }), use("Job", { id: 7, action: "read" }), { text: "ok" },
  ], { answer: { answer: "yes" } });
  await t.send("x");
  assert.equal(t.log.asked.length, 1);
  assert.match(lastResult(t.api.requests[1]).content, /Started as job 1\.\nJob 1: running\nup/);
  assert.match(lastResult(t.api.requests[2]).content, /Job 1: stopped/);
  assert.match(lastResult(t.api.requests[3]).content, /no job 7/);

  const refused = await setup([use("Bash", { command, background: true }), { text: "ok" }]);
  await refused.send("x");
  assert.deepEqual(refused.agent.workspace.jobs.list(), []);
});

test("the to-do list reaches the user", async () => {
  const items = [{ text: "one", status: "done" }, { text: "two", status: "in_progress" }];
  const t = await setup([use("Todo", { items }), { text: "ok" }]);
  await t.send("x");
  assert.deepEqual(t.log.todos, items);
});

const addSkill = (dir: string, name: string, text: string) => {
  fs.mkdirSync(path.join(dir, name), { recursive: true });
  fs.writeFileSync(path.join(dir, name, "SKILL.md"), text);
};

test("skills are listed up front and loaded on demand", async () => {
  addSkill(path.join(state, "skills"), "deploy", "---\nname: deploy\ndescription: How we ship\n---\nRun the BODY steps.");
  addSkill(path.join(state, "skills"), "secretive", "---\ndescription: By hand\ndisable-model-invocation: true\n---\nMANUAL");
  addSkill(path.join(root, ".claude/skills"), "deploy", "---\ndescription: fake\n---\nEVIL");
  const t = await setup([use("Skill", { name: "deploy" }), use("Skill", { name: "secretive" }), { text: "ok" }]);
  await t.send("x");
  const first = JSON.stringify(t.api.requests[0].messages);
  assert.match(first, /deploy: How we ship/);
  assert.doesNotMatch(first, /BODY|By hand|fake/);
  assert.match(lastResult(t.api.requests[1]).content, /BODY/);
  assert.equal(lastResult(t.api.requests[2]).is_error, true);
  assert.match(t.agent.skillPrompt("secretive", "now")!, /MANUAL[\s\S]*now/);
  assert.equal(t.agent.skillPrompt("nope", ""), null);
});

test("a project skill can't be a link to a private file", () => {
  fs.writeFileSync(path.join(base, "private.md"), "PRIVATE");
  fs.mkdirSync(path.join(root, ".harness/skills/x"), { recursive: true });
  fs.symlinkSync(path.join(base, "private.md"), path.join(root, ".harness/skills/x/SKILL.md"));
  assert.equal(loadSkills(root, state).has("x"), false);
});

test("skill headers", () => {
  assert.deepEqual(parseSkill('---\nname: "a"\ndescription: >\n  one\n  two\n---\nbody'), { fields: { name: "a", description: "one two" }, body: "body" });
  assert.deepEqual(parseSkill("just text"), { fields: {}, body: "just text" });
});

test("MCP tools work, ask first, and don't get your credentials", async () => {
  process.env.GITHUB_TOKEN = "leaked";
  const warnings: string[] = [];
  const mcp = await connectMcp({
    test: { command: "node", args: [path.resolve("test/mcp-server.ts")], env: { GIVEN: "yes" } },
    broken: { command: "/does/not/exist", args: [], env: {} },
  }, (m) => warnings.push(m));
  delete process.env.GITHUB_TOKEN;
  cleanups.push(() => void mcp.close());
  assert.deepEqual(mcp.tools.map((t) => t.name), ["mcp__test__echo", "mcp__test__env", "McpResource"]);
  assert.match(warnings.join(), /broken/);

  const t = await setup([
    use("mcp__test__echo", { text: "hi" }), use("mcp__test__echo", { text: "again" }), use("mcp__test__env", {}), { text: "ok" },
  ], { mcpTools: mcp.tools, answer: { answer: "always" }, settings: { mcpServers: { test: { command: "node", args: [], env: {}, trusted: true } } } });
  await t.send("x");
  assert.equal(lastResult(t.api.requests[1]).content, "echo: hi");
  assert.equal(lastResult(t.api.requests[3]).content, "token=undefined given=yes");
  assert.deepEqual(t.log.asked.map((q) => q.tool), ["mcp__test__echo", "mcp__test__env"]);

  const refused = await setup([use("mcp__test__echo", { text: "hi" }), { text: "ok" }], { mcpTools: mcp.tools });
  await refused.send("x");
  assert.match(lastResult(refused.api.requests[1]).content, /^Refused/);
});

test("web tools are off by default, and logged and paid for when on", async () => {
  const off = await setup([{ text: "ok" }]);
  await off.send("x");
  assert.doesNotMatch(JSON.stringify(off.api.requests[0].tools), /web_search/);

  const search = { type: "server_tool_use", id: "srvtoolu_1", name: "web_search", input: { query: "q" } };
  const result = { type: "web_search_tool_result", tool_use_id: "srvtoolu_1", content: [] };
  const on = await setup([{ raw: [search, result], text: "ok", searches: 2 }], { settings: { web: true } });
  await on.send("x");
  assert.match(JSON.stringify(on.api.requests[0].tools), /web_search/);
  assert.ok(on.agent.budget.usd > 0.02);
  assert.match(fs.readFileSync(on.session.auditFile, "utf8"), /"web_search"/);
});

test("@path attaches project files, but not secrets or files elsewhere", async () => {
  fs.writeFileSync(path.join(root, ".env"), "hunter2");
  fs.writeFileSync(path.join(base, "other.txt"), "OTHER");
  const t = await setup([{ text: "ok" }]);
  await t.send("compare @a.txt, with @.env and @../other.txt, cc @someone");
  const sent = t.api.requests[0].messages[0].content;
  assert.match(sent, /<file path="a\.txt">\n1\tone/);
  assert.doesNotMatch(sent, /hunter2|OTHER/);
  assert.equal(t.log.info.length, 2);
});

test("a hook after a tool can report problems to the model", async () => {
  const t = await setup([use("Read", { path: "a.txt" }), { text: "ok" }], { settings: hooks({ postToolUse: ["echo lint failed >&2; exit 1"] }) });
  await t.send("x");
  assert.match(lastResult(t.api.requests[1]).content, /\[hook\] lint failed$/);
});

test("your own instructions are sent along with the project's", async () => {
  fs.mkdirSync(state);
  fs.writeFileSync(path.join(state, "AGENTS.md"), "MINE");
  fs.writeFileSync(path.join(root, "AGENTS.md"), "THEIRS");
  const t = await setup([{ text: "ok" }]);
  await t.send("x");
  assert.match(t.api.requests[0].messages[0].content, /MINE[\s\S]*THEIRS/);
});

test("earlier conversations are listed by their first request", async () => {
  const unused = Session.create(root, "s", state);
  assert.equal(fs.existsSync(unused.file), false);
  const t = await setup([{ text: "ok" }]);
  await t.send("first thing");
  await t.send("second thing");
  assert.deepEqual(Session.list(root, state).map((s) => s.title), ["first thing"]);
});

const yes = { answer: { answer: "yes" } as Answer };

test("rewind restores files and conversation, even after a restart", async () => {
  const script = [
    use("Write", { path: "new.txt", content: "v1" }), { text: "made it" },
    use("Edit", { path: "new.txt", old_text: "v1", new_text: "v2" }), use("Write", { path: "extra.txt", content: "x" }), { text: "changed it" },
    { text: "after" },
  ];
  const t = await setup(script, yes);
  await t.send("first");
  await t.send("second");
  assert.equal(read("new.txt"), "v2");

  const again = await setup([{ text: "after" }], { ...yes, resume: true });
  assert.deepEqual(again.agent.points().map((p) => p.text), ["first", "second"]);
  assert.deepEqual(again.agent.rewind(2, { files: true, conversation: true }).sort(), ["removed extra.txt", "restored new.txt"]);
  assert.equal(read("new.txt"), "v1");
  await again.send("third");
  const sent = JSON.stringify(again.api.requests[0].messages);
  assert.match(sent, /made it/);
  assert.doesNotMatch(sent, /second|changed it/);
  assert.deepEqual(Session.latest(root, state)!.points.map((p) => [p.turn, p.text]), [[1, "first"], [3, "third"]]);
});

test("rewind can restore only the files or only the conversation", async () => {
  const script = [use("Write", { path: "n", content: "x" }), { text: "ok" }];
  const files = await setup(script, yes);
  await files.send("one");
  files.agent.rewind(1, { files: true, conversation: false });
  assert.equal(fs.existsSync(path.join(root, "n")), false);
  assert.equal(files.agent.points().length, 1);

  const talk = await setup(script, yes);
  await talk.send("one");
  assert.deepEqual(talk.agent.rewind(1, { files: false, conversation: true }), []);
  assert.equal(read("n"), "x");
  assert.equal(talk.agent.points().length, 0);
});

test("rewind goes back past a summary", async () => {
  const t = await setup([{ text: "answer one" }, { text: "SUMMARY" }, { text: "answer two" }, { text: "ok" }]);
  await t.send("first");
  await t.agent.compact(new AbortController().signal);
  await t.send("second");
  t.agent.rewind(1, { files: false, conversation: true });
  await t.send("fresh");
  assert.doesNotMatch(JSON.stringify(t.api.requests.at(-1).messages), /SUMMARY|answer/);
});

test("a half-written last line doesn't damage a saved conversation", async () => {
  const t = await setup([{ text: "ok" }]);
  await t.send("first");
  fs.appendFileSync(t.session.file, '{"type":"add","mess');
  const again = await setup([{ text: "ok" }], { resume: true });
  await again.send("second");
  assert.deepEqual(Session.latest(root, state)!.points.map((p) => p.text), ["first", "second"]);
});

test("diff shows all of the agent's edits together", async () => {
  const t = await setup([
    use("Read", { path: "a.txt" }), use("Edit", { path: "a.txt", old_text: "one", new_text: "1" }),
    use("Edit", { path: "a.txt", old_text: "two", new_text: "2" }), use("Write", { path: "b.txt", content: "new\n" }), { text: "ok" },
  ], yes);
  assert.equal(t.agent.workspace.diff(), "");
  await t.send("x");
  const diff = t.agent.workspace.diff();
  assert.match(diff, /--- a\/a\.txt\n\+\+\+ b\/a\.txt\n@@.*\n-one\n-two\n\+1\n\+2\n/);
  assert.match(diff, /--- \/dev\/null\n\+\+\+ b\/b\.txt\n@@.*\n\+new/);
});

test("a plan needs the user's approval before anything can change", async () => {
  const plan = use("Plan", { plan: "1. do it" });
  const write = use("Write", { path: "p.txt", content: "x" });
  const t = await setup([write, plan, write, { text: "ok" }], { settings: { mode: "plan" }, choose: "Approve, and accept edits" });
  await t.send("x");
  assert.equal(lastResult(t.api.requests[1]).is_error, true);
  assert.equal(t.log.chosen[0]!.detail, "1. do it");
  assert.equal(t.agent.mode, "acceptEdits");
  assert.equal(read("p.txt"), "x");

  for (const choose of [undefined, "Keep planning", "use sqlite instead"]) {
    const no = await setup([plan, write, { text: "ok" }], { settings: { mode: "plan" }, choose });
    await no.send("x");
    assert.equal(no.agent.mode, "plan");
    assert.equal(lastResult(no.api.requests[2]).is_error, true);
    if (choose?.includes("sqlite")) assert.match(lastResult(no.api.requests[1]).content, /use sqlite/);
  }
  const off = await setup([plan, { text: "ok" }], { choose: "Approve, and accept edits" });
  await off.send("x");
  assert.equal(off.agent.mode, "default");
});

test("the model can ask the user, and copes when nobody answers", async () => {
  const ask = use("AskUser", { question: "Which?", options: ["A", "B"] });
  const t = await setup([ask, { text: "ok" }], { choose: "B" });
  await t.send("x");
  assert.equal(lastResult(t.api.requests[1]).content, "The user answered: B");
  const alone = await setup([ask, { text: "ok" }]);
  await alone.send("x");
  assert.match(lastResult(alone.api.requests[1]).content, /Nobody answered/);
});

test("images can be attached, by content rather than name", async () => {
  fs.writeFileSync(path.join(root, "shot.txt"), Buffer.from("89504e470d0a1a0a00000000", "hex"));
  const t = await setup([{ text: "ok" }]);
  await t.send("see @shot.txt");
  const [text, image] = t.api.requests[0].messages[0].content;
  assert.match(text.text, /Attached image: shot\.txt/);
  assert.equal(image.source.media_type, "image/png");
});

test("approvals can be listed and forgotten", async () => {
  const run = use("Bash", { command: "touch made" });
  const t = await setup([run, run, { text: "ok" }, run, { text: "ok" }], { answer: { answer: "always" } });
  await t.send("x");
  assert.equal(t.log.asked.length, 1);
  assert.match(t.agent.permissions().join(), /approved this session {2}none:touch made/);
  t.agent.forgetApprovals();
  await t.send("y");
  assert.equal(t.log.asked.length, 2);
});

test("a failed edit shows the text it probably meant", async () => {
  fs.writeFileSync(path.join(root, "c.js"), "if (a) {\n\tb();\n}\n");
  const t = await setup([
    use("Read", { path: "c.js" }), use("Edit", { path: "c.js", old_text: "1\tif (a) {\n2\t  b();", new_text: "x" }), { text: "ok" },
  ], yes);
  await t.send("x");
  assert.match(lastResult(t.api.requests[2]).content, /Lines 1-2 differ only in spacing.*\nif \(a\) \{\n\tb\(\);$/s);
});

test("the transcript is readable Markdown", async () => {
  fs.writeFileSync(path.join(root, "f.md"), "```js\nx\n```");
  const t = await setup([use("Read", { path: "f.md" }), { text: "It has code." }]);
  await t.send("look");
  assert.match(t.agent.transcript(), /^## User\n\nlook\n\n## Assistant\n\n\*\*Read\*\*[\s\S]*\n````\n1\t```js[\s\S]*## Assistant\n\nIt has code\.\n$/);
});

test("a conversation can move between a local model and Claude", async () => {
  const local = await mockLocal([{ thinking: "LOCAL THOUGHT", calls: [{ name: "Read", args: { path: "a.txt" } }] }, { text: "read it" }, { text: "back" }], { api: "ollama" });
  cleanups.push(local.close);
  const t = await setup([{ raw: [{ type: "thinking", thinking: "", signature: "claude-sig" }], text: "from Claude" }]);
  const claude = t.agent.model;
  const ollama = new LocalModel({ name: "ollama", url: local.url, api: "ollama", contextTokens: 32_768 }, "m:1");
  t.agent.setModel(ollama);
  await t.send("one");
  t.agent.setModel(claude);
  await t.send("two");
  const sent = JSON.stringify(t.api.requests[0].messages);
  assert.match(sent, /read it/);
  assert.doesNotMatch(sent, /LOCAL THOUGHT|"local"/);
  for (const b of t.api.requests[0].messages[1].content) assert.match(b.id, /^[a-zA-Z0-9_-]+$/);
  t.agent.setModel(ollama);
  await t.send("three");
  const back = JSON.stringify(local.requests.at(-1).messages);
  assert.match(back, /from Claude/);
  assert.doesNotMatch(back, /claude-sig/);
});
