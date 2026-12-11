// Taking back what commands changed, and stopping them when the harness is killed.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { Session } from "../src/agent/session.ts";
import { makeApp } from "./app-setup.ts";
import { base, cleanups, lastResult, read, root, setup, skip, state, use } from "./setup.ts";

const yes = { answer: { answer: "yes" as const } };
const bash = (command: string) => use("Bash", { command });
const at = (name: string) => path.join(root, name);
const gitInit = () => execFileSync("git", ["init", "-q"], { cwd: root });

for (const git of [true, false]) {
  test(`undo takes back what a command changed, made and deleted (${git ? "git" : "no git"})`, { skip }, async () => {
    if (git) gitInit();
    fs.writeFileSync(at("gone.sh"), "bye", { mode: 0o755 });
    fs.writeFileSync(at("touched.txt"), "same");
    fs.mkdirSync(at("node_modules"));
    if (git) fs.writeFileSync(at(".gitignore"), "node_modules\n");
    const t = await setup([bash("echo three >> a.txt; mkdir -p new; echo hi > new/b.txt; rm gone.sh; touch touched.txt; echo x > node_modules/x"), { text: "ok" }], yes);
    await t.send("go");
    assert.deepEqual(t.agent.workspace.changedByCommands().sort(), ["a.txt", "gone.sh", "new/b.txt"]);
    assert.match(t.agent.workspace.diff(), /\+three/);
    const again = Session.open(t.session.file); // all of it survives a restart
    assert.deepEqual(again.changes, t.session.changes);
    assert.deepEqual(t.agent.undo().sort(), ["removed new/b.txt", "restored a.txt", "restored gone.sh"]);
    assert.deepEqual([read("a.txt"), read("gone.sh"), fs.existsSync(at("new/b.txt"))], ["one\ntwo\n", "bye", false]);
    assert.equal(fs.statSync(at("gone.sh")).mode & 0o777, 0o755);
    assert.ok(fs.existsSync(at("node_modules/x")));
  });
}

test("edits and commands to the same file are undone in order, and /tree brings them back", { skip }, async () => {
  const t = await setup([
    use("Read", { path: "a.txt" }), use("Edit", { path: "a.txt", old_text: "two", new_text: "2" }), bash("echo 3 >> a.txt; rm -f nothing"), { text: "ok" }, { text: "ok" },
  ], yes);
  await t.send("go");
  assert.equal(read("a.txt"), "one\n2\n3\n");
  t.agent.rewind(1, { files: true, conversation: true });
  assert.equal(read("a.txt"), "one\ntwo\n");
  await t.send("other");
  assert.deepEqual(t.agent.workspace.changedByCommandsUntil(t.session.editsUpTo(1)), ["a.txt"]);
  t.agent.go(1, true);
  assert.equal(read("a.txt"), "one\n2\n3\n");
  t.agent.go(2, true);
  assert.equal(read("a.txt"), "one\ntwo\n");
});

test("an edit while a command runs is told apart from what the command did", { skip }, async () => {
  const t = await setup([{ text: "" }], yes);
  const { workspace } = t.agent;
  await t.send("x");
  await workspace.whileTracking("slow", async () => {
    fs.writeFileSync(at("a.txt"), "by command\n");
    workspace.markSeen(at("a.txt"), "by command\n");
    workspace.save(at("a.txt"), "by edit\n", workspace.currentVersion(at("a.txt")));
  });
  const { changes } = t.session;
  assert.deepEqual(changes.map((c) => [c.by, c.before!.toString(), c.content!.toString()]).sort(), [["a command", "one\ntwo\n", "by command\n"], [undefined, "by command\n", "by edit\n"]].sort());
  t.agent.undo();
  assert.equal(read("a.txt"), "one\ntwo\n");
});

test("overlapping commands are both tracked, once", { skip }, async () => {
  const t = await setup([{ text: "" }]);
  await t.send("x");
  const { workspace } = t.agent;
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  await Promise.all([
    workspace.whileTracking("one", async () => (fs.writeFileSync(at("1"), "1"), wait(80))),
    workspace.whileTracking("two", async () => (await wait(40), fs.writeFileSync(at("2"), "2"), wait(120))),
  ]);
  assert.deepEqual(workspace.changedByCommands().sort(), ["1", "2"]);
  assert.equal(t.session.changes.length, 2);
});

test("a file that was only ignored before isn't taken for a new one", { skip }, async () => {
  gitInit();
  fs.writeFileSync(at(".gitignore"), "data.txt\n");
  fs.writeFileSync(at("data.txt"), "precious");
  await new Promise((r) => setTimeout(r, 20));
  const t = await setup([bash("echo > .gitignore"), bash("echo data.txt > .gitignore"), { text: "ok" }], yes);
  await t.send("go");
  t.agent.undo();
  assert.equal(read("data.txt"), "precious");
  assert.equal(read(".gitignore"), "data.txt\n");
});

test("credentials aren't copied, links aren't followed, and what can't be kept is counted", { skip }, async () => {
  fs.writeFileSync(path.join(base, "outside.txt"), "OUTSIDE");
  fs.writeFileSync(at(".env"), "KEY=sekrit");
  fs.writeFileSync(at("big.bin"), Buffer.alloc(1_500_000));
  const t = await setup([bash(`ln -s ../outside.txt link; rm -f a.txt; ln -s ../outside.txt a.txt; echo x >> big.bin`), { text: "ok" }], yes);
  await t.send("go");
  assert.match(lastResult(t.api.requests[1]).content, /3 changed files can't be brought back/);
  assert.doesNotMatch(fs.readFileSync(t.session.file, "utf8"), new RegExp(`${Buffer.from("OUTSIDE").toString("base64").slice(0, 8)}|${Buffer.from("KEY=sekrit").toString("base64").slice(0, 10)}`));
  t.agent.undo();
  assert.equal(fs.readFileSync(path.join(base, "outside.txt"), "utf8"), "OUTSIDE");
});

test("the user decides about files that changed while a command ran", { skip }, async () => {
  const script = () => [use("Write", { path: "w.txt", content: "w" }), bash("echo 3 >> a.txt; true > made"), { text: "ok" }];
  const asked: string[] = [];
  const run = (choice: number | null) => makeApp(["go", "/undo"], script(), {
    setup: (app) => {
      app.front.pick = async (q) => (asked.push(q), choice);
      app.agent.setMode("acceptEdits");
      app.setOutput({ ask: async () => ({ answer: "yes" }) });
    },
  });
  await run(null);
  assert.match(asked[0]!, /by the command or by you: (a\.txt, made|made, a\.txt)\./);
  assert.deepEqual([read("a.txt"), read("w.txt")], ["one\ntwo\n3\n", "w"]);
  fs.rmSync(at("w.txt"));
  await run(1);
  assert.equal(read("a.txt"), "one\ntwo\n3\n3\n");
  assert.equal(fs.existsSync(at("w.txt")), false);
  await run(0);
  assert.equal(read("a.txt"), "one\ntwo\n3\n3\n");
});

test("commands and scripts stop when the harness is killed by force", { skip }, async () => {
  const program = `
    import { startSandboxed, launchScript } from ${JSON.stringify(path.resolve("src/safety/sandbox.ts"))};
    const opts = { root: ${JSON.stringify(root)}, network: "none", timeoutMs: 60000 };
    await startSandboxed(["/bin/bash", "-c", "true"], opts).done; // one that's over
    startSandboxed(["/bin/bash", "-c", "echo $$ > pid1; sleep 61 & sleep 62"], opts);
    const s = launchScript("while (true);");
    console.log(s.child.pid);`;
  const child = spawn("node", ["--input-type=module", "-e", program], { cwd: root, stdio: ["ignore", "pipe", "inherit"] });
  cleanups.push(() => child.kill("SIGKILL"));
  const script = await new Promise<number>((r) => child.stdout.on("data", (d) => r(Number(String(d)))));
  while (!fs.existsSync(at("pid1")) || !read("pid1").trim()) await new Promise((r) => setTimeout(r, 20));
  const alive = (group: number) => {
    try {
      return process.kill(-group, 0);
    } catch {
      return false;
    }
  };
  const groups = [Number(read("pid1")), script];
  // The shell may not lead its group, so ask for the group.
  groups[0] = Number(execFileSync("/bin/ps", ["-o", "pgid=", "-p", String(groups[0])], { encoding: "utf8" }));
  assert.deepEqual(groups.map(alive), [true, true]);
  child.kill("SIGKILL");
  for (let i = 0; i < 100 && groups.some(alive); i++) await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(groups.map(alive), [false, false]);
});

test("a file replaced by a folder doesn't stop undo, and too much at once is only counted", { skip }, async () => {
  const t = await setup([
    bash("rm a.txt; mkdir a.txt; echo x > a.txt/in; echo y > other"), { text: "ok" },
    bash("for i in $(seq 250); do echo $i > f$i; done"), { text: "ok" },
  ], yes);
  await t.send("go");
  t.agent.workspace.diff();
  assert.deepEqual(t.agent.undo().sort(), ["kept a.txt: it changed after the agent's edit", "removed a.txt/in", "removed other"]);
  await t.send("many");
  assert.match(lastResult(t.api.requests.at(-1)).content, /250 changed files can't be brought back/);
  assert.equal(t.session.changes.length, 0);
});
