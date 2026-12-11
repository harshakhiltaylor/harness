import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { test } from "node:test";
import { queue, runScript, ScriptProcess } from "../src/scripts/process.ts";
import { HOME } from "../src/safety/paths.ts";
import { cleanups, root, skip } from "./setup.ts";

const never = new AbortController().signal;
async function run(code: string, callTool: (name: string, input: any) => Promise<string> = async (name, input) => `${name}:${JSON.stringify(input)}`, signal = never) {
  const logs: string[] = [];
  const value = await runScript(code, { callTool, signal, log: (t) => void logs.push(t), args: "given" });
  return { value, logs };
}

test("a script computes, calls tools and returns", { skip }, async () => {
  const r = await run(`
    console.log("hi", { a: 1 });
    const [a, b] = await parallel(["x", "y"], (p) => tools.Read({ path: p }));
    const failed = await tools.Bad({}).catch((e) => e.message);
    return { a, b, args, failed };`,
  async (name, input) => {
    if (name === "Bad") throw new Error("Refused: no");
    return input.path.toUpperCase();
  });
  assert.deepEqual(r, { value: { a: "X", b: "Y", args: "given", failed: "Refused: no" }, logs: ['hi {\n  "a": 1\n}'] });
  await assert.rejects(run("return nope"), /nope is not defined/);
  await assert.rejects(run("return (("), /Unexpected/);
});

test("a script can't reach files, the network, other programs or the environment", { skip }, async () => {
  fs.writeFileSync(path.join(root, "private.txt"), "private");
  process.env.HARNESS_TEST_SECRET = "s3cret";
  let visits = 0;
  const server = http.createServer((_, res) => (visits++, res.end("hi"))).listen(0, "127.0.0.1");
  await new Promise((r) => server.on("listening", r));
  cleanups.push(() => server.close());
  const { port } = server.address() as AddressInfo;
  const attempts = {
    read: `(await import("node:fs")).readFileSync(${JSON.stringify(path.join(root, "private.txt"))}, "utf8")`,
    list: `(await import("node:fs")).readdirSync(${JSON.stringify(HOME)})`,
    write: `(await import("node:fs")).writeFileSync(${JSON.stringify(path.join(root, "pwned"))}, "x")`,
    tmp: `(await import("node:fs")).writeFileSync("/private/tmp/harness-pwned", "x")`,
    spawn: `(() => { const r = cp.spawnSync("/bin/ls", ["/"]); if (r.error) throw r.error; return r.status === 0 ? "ran" : (() => { throw new Error("blocked") })(); })()`,
    fetch: `await fetch("http://127.0.0.1:${port}/").catch((e) => { throw new Error(e.cause?.code) })`,
    dns: `await (await import("node:dns/promises")).lookup("example.com")`,
    kill: `process.kill(${process.pid}, 0)`,
  };
  for (const [name, code] of Object.entries(attempts)) {
    const r = await run(`const cp = await import("node:child_process"); try { return ["did", ${code}]; } catch (e) { return ["blocked", e.message]; }`);
    assert.equal((r.value as string[])[0], "blocked", `${name}: ${JSON.stringify(r.value)}`);
  }
  delete process.env.HARNESS_TEST_SECRET;
  const env = (await run("return process.env")).value as object;
  assert.doesNotMatch(JSON.stringify(env), /s3cret|HOME/i);
  assert.ok(!JSON.stringify(env).includes(path.basename(HOME)));
  assert.ok(!fs.existsSync("/private/tmp/harness-pwned"));
  assert.equal(visits, 0);
});

test("scripts that hang, crash, flood or forge messages are contained", { skip }, async () => {
  const script = new ScriptProcess(() => {});
  await assert.rejects(script.do({ t: "run", code: "while (true);", args: "" }, { signal: never, seconds: 0.5 }), /0\.5 seconds without/);
  assert.equal(script.alive, false);
  await assert.rejects(script.do({ t: "run", code: "", args: "" }, { signal: never }), /without calling/);
  await assert.rejects(run("process.exit(0)"), /process ended/);
  await assert.rejects(run("const a = []; while (true) a.push(new Array(1e6).fill(1.5));"), /process ended/);
  await assert.rejects(run('return "x".repeat(30_000_000)'), /too much/);
  // Made-up messages: unknown work, results nobody asked for, and junk.
  const r = await run(`for (const m of ['{"t":"call","id":1,"from":99,"name":"Write"}', '{"t":"done","id":77,"ok":true}', "junk", "null", "[]"]) process.stdout.write(m + "\\n"); return 1;`);
  assert.equal(r.value, 1);
  assert.equal((await run("for (let i = 0; i < 1000; i++) await tools.A({}); return tools.A({}).catch((e) => e.message)")).value, "this script has made 1000 calls, which is the most it may");
});

test("waiting for a tool doesn't count as hanging, and interrupting stops at once", { skip }, async () => {
  const script = new ScriptProcess(() => {});
  const slow = () => new Promise<string>((r) => setTimeout(() => r("ok"), 900));
  assert.equal(await script.do({ t: "run", code: "return tools.Slow({})", args: "" }, { signal: never, seconds: 0.3, callTool: slow }), "ok");
  script.end();
  const stop = new AbortController();
  const going = run("await new Promise(() => {})", undefined, stop.signal);
  setTimeout(() => stop.abort(), 200);
  await assert.rejects(going, /interrupted/);
});

test("the queue keeps to its limit, also after failures", async () => {
  const inLine = queue(() => 2);
  let now = 0, most = 0;
  const work = (fail: boolean) => inLine(async () => {
    most = Math.max(most, ++now);
    await new Promise((r) => setTimeout(r, 5));
    now--;
    if (fail) throw new Error("x");
  }).catch(() => {});
  await Promise.all(Array.from({ length: 9 }, (_, i) => work(i % 3 === 0)));
  assert.deepEqual([now, most], [0, 2]);
});
