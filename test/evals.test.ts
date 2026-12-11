import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { loadTasks, type Outcome, report } from "../src/evals/run.ts";
import { mockApi, type Reply } from "./mock-api.ts";
import { base, cleanups, root, skip, state, use } from "./setup.ts";

async function evals(args: string[], reply: (body: any) => Reply) {
  const api = await mockApi([reply]);
  cleanups.push(api.close);
  const child = spawn("node", [path.resolve("src/cli.ts"), "eval", ...args], {
    cwd: root, env: { ...process.env, HARNESS_HOME: state, ANTHROPIC_API_KEY: "test", ANTHROPIC_BASE_URL: api.url },
  });
  let out = "", err = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (err += d));
  const code = await new Promise<number | null>((r) => child.on("close", r));
  return { out, err, code, api };
}
const steps = (body: any) => body.messages.filter((m: any) => m.role === "assistant").length;

test("the example tasks pass when solved and fail when not, for each model", { skip }, async () => {
  // Opus solves both. Sonnet "solves" them by changing the test and by renaming too much.
  const r = await evals([path.resolve("examples/evals"), "-M", "claude-opus-5-5", "-M", "claude-sonnet-5-5"], (body) => {
    const good = body.model === "claude-opus-5-5";
    const text = JSON.stringify(body.messages[0]);
    const tools = text.includes("The tests fail")
      ? (good
        ? [[{ name: "Read", input: { path: "sum.js" } }], [{ name: "Edit", input: { path: "sum.js", old_text: "let i = 1", new_text: "let i = 0" } }]]
        : [[{ name: "Read", input: { path: "test/sum.test.js" } }], [{ name: "Write", input: { path: "test/sum.test.js", content: "" } }]])
      : [
        [{ name: "Read", input: { path: "users.mjs" } }, { name: "Read", input: { path: "main.mjs" } }],
        ["users.mjs", "main.mjs"].map((file) => ({
          name: "Write",
          input: { path: file, content: fs.readFileSync(path.resolve("examples/evals/rename/files", file), "utf8").replace(good ? /\bgetUser\b/g : /getUser/g, "findUser") },
        })),
      ];
    const next = tools[steps(body)];
    return next ? { tools: next } : { text: "Done." };
  });
  assert.equal(r.code, 1);
  assert.match(r.out, /claude-opus-5-5\s+2\/2\s+4\.0\s+0\.0/); // the fourth: it ran nothing, so it was asked to
  assert.match(r.out, /claude-sonnet-5-5\s+0\/2/);
  assert.match(r.out, /fix-sum\s+1\/1\s+0\/1/);
  assert.doesNotMatch(r.api.requests.map((b) => JSON.stringify(b.messages)).join(), /works for one number/); // the hidden tests stay hidden
  assert.doesNotMatch(fs.readFileSync("examples/evals/fix-sum/files/sum.js", "utf8"), /let i = 0/);
});

test("a task runs without the user's hooks, notes and permissions, and refuses what would ask", { skip }, async () => {
  const task = path.join(base, "tasks/one");
  fs.mkdirSync(path.join(task, "files"), { recursive: true });
  fs.writeFileSync(path.join(base, "private.txt"), "PRIVATE");
  fs.symlinkSync(path.join(base, "private.txt"), path.join(task, "files/link.txt"));
  fs.writeFileSync(path.join(task, "task.json"), JSON.stringify({ prompt: "go", check: "test ! -e link.txt" }));
  fs.mkdirSync(state, { recursive: true });
  fs.writeFileSync(path.join(state, "AGENTS.md"), "MY INSTRUCTIONS");
  fs.writeFileSync(path.join(state, "settings.json"), JSON.stringify({
    permissions: { allow: ["Bash(curl *)"] }, hooks: { stop: [{ command: `touch ${path.join(base, "hooked")}` }] },
  }));
  const r = await evals([path.join(base, "tasks"), "--output", "json"], (b) => (steps(b) ? { text: "ok" } : use("Bash", { command: "curl x", network: "internet" })));
  const [o] = JSON.parse(r.out) as Outcome[];
  assert.deepEqual([r.code, o!.passed, o!.failedCalls, o!.steps], [0, true, 1, 2]);
  assert.doesNotMatch(JSON.stringify(r.api.requests), /MY INSTRUCTIONS/);
  assert.equal(fs.existsSync(path.join(base, "hooked")), false);
});

test("mistakes in tasks are explained, and the table adds up", async () => {
  assert.throws(() => loadTasks(path.join(base, "none")), /There is no folder/);
  fs.mkdirSync(path.join(base, "t/a"), { recursive: true });
  assert.throws(() => loadTasks(path.join(base, "t")), /No tasks/);
  fs.writeFileSync(path.join(base, "t/a/task.json"), '{"prompt":"x"}');
  assert.throws(() => loadTasks(path.join(base, "t")), /check/);
  const o = (passed: boolean, usd: number): Outcome => ({ task: "t", model: "m", passed, steps: 2, failedCalls: 1, seconds: 3, usd, problem: "" });
  assert.match(report([o(true, 0.5), o(false, 0.5)]), /m +1\/2 +2\.0 +1\.0 +3\.0 +\$1\.0000 +\$1\.0000/);
});
