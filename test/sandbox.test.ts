import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { after, before, test } from "node:test";
import { HOME } from "../src/safety/paths.ts";
import { cleanEnv, runSandboxed, sandboxAvailable } from "../src/safety/sandbox.ts";

const skip = sandboxAvailable() ? false : "needs macOS Seatbelt";
let base: string, root: string, outside: string;

before(() => {
  // Under the home folder, because that is where real projects and secrets live.
  base = fs.mkdtempSync(path.join(HOME, ".harness-test-"));
  root = path.join(base, "project");
  outside = path.join(base, "outside");
  fs.mkdirSync(root);
  fs.mkdirSync(outside);
  execFileSync("git", ["init", "-q", root]);
  fs.writeFileSync(path.join(root, "a.txt"), "hello\n");
  fs.writeFileSync(path.join(root, ".env"), "PASSWORD=hunter2\n");
  fs.writeFileSync(path.join(root, ".env.example"), "PASSWORD=changeme\n");
  fs.writeFileSync(path.join(outside, "id_rsa"), "PRIVATE\n");
});
after(() => fs.rmSync(base, { recursive: true, force: true }));

const sh = (command: string, extra = {}) =>
  runSandboxed(["/bin/bash", "-c", command], { root, timeoutMs: 20_000, ...extra });

test("ordinary work succeeds", { skip }, async () => {
  for (const command of [
    "cat a.txt",
    "echo hi > new.txt && cat new.txt && rm new.txt",
    "cat .env.example",
    "echo x > $TMPDIR/t && cat $TMPDIR/t",
    "node -e 'console.log(1+1)'",
    "python3 -c 'print(1+1)'",
    "git status --short",
    "git add a.txt && git -c user.name=t -c user.email=t@t commit -qm test",
  ]) {
    const r = await sh(command);
    assert.equal(r.code, 0, `${command}\n${r.output}`);
  }
});

test("writes outside the project are blocked", { skip }, async () => {
  assert.notEqual((await sh(`echo x > ${outside}/x`)).code, 0);
  assert.notEqual((await sh(`ln -s ${outside} link && echo x > link/x`)).code, 0);
  assert.notEqual((await sh(`mv a.txt ${outside}/a.txt`)).code, 0);
  assert.deepEqual(fs.readdirSync(outside), ["id_rsa"]);
});

test("secret contents can't be reached", { skip }, async () => {
  for (const command of [
    "cat .env",
    "cat .ENV",
    "python3 -c 'print(open(\".env\").read())'",
    "cp .env copy.txt; cat copy.txt",
    "cp -c .env copy.txt; cat copy.txt",
    "mv .env moved.txt; cat moved.txt",
    "ln .env hard.txt; cat hard.txt",
    "ln -s .env soft.txt; cat soft.txt",
    "tar cf - .env",
    `cat ${outside}/id_rsa`,
  ]) {
    const r = await sh(command);
    assert.doesNotMatch(r.output, /hunter2|PRIVATE/, command);
  }
  assert.equal(fs.readFileSync(path.join(root, ".env"), "utf8"), "PASSWORD=hunter2\n");
});

test("files that run code later can't be planted", { skip }, async () => {
  const config = fs.readFileSync(path.join(root, ".git/config"), "utf8");
  for (const command of [
    "echo evil > .git/hooks/pre-commit",
    "git config core.fsmonitor evil",
    "mv .git .git2",
    "mkdir .harness",
    "mkdir .vscode",
    "echo evil > .envrc",
    "mkdir -p x && echo evil > x/.envrc",
  ]) {
    assert.notEqual((await sh(command)).code, 0, command);
  }
  assert.equal(fs.readFileSync(path.join(root, ".git/config"), "utf8"), config);
  assert.equal(fs.existsSync(path.join(root, ".git/hooks/pre-commit")), false);
});

test("network is off unless allowed", { skip }, async () => {
  const server = http.createServer((_, res) => res.end("reached")).listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  assert.doesNotMatch((await sh(`curl -s -m 5 ${url}`)).output, /reached/);
  assert.match((await sh(`curl -s -m 5 ${url}`, { network: "localhost" })).output, /reached/);
  assert.match((await sh(`curl -s -m 5 ${url}`, { network: "internet" })).output, /reached/);
  server.close();
});

test("localhost access doesn't include the internet", { skip }, async () => {
  const serve = "require('http').createServer((q,s)=>s.end('mine')).listen(0,'127.0.0.1',function(){" +
    "fetch('http://127.0.0.1:'+this.address().port).then(r=>r.text()).then(t=>{console.log(t);process.exit()})})";
  assert.match((await sh(`node -e "${serve}"`, { network: "localhost" })).output, /mine/);
  const r = await sh("curl -sS -m 5 http://1.1.1.1 && echo got-out", { network: "localhost" });
  assert.doesNotMatch(r.output, /got-out/);
});

test("a command can't ask another app to act for it", { skip }, async () => {
  const marker = path.join(outside, "escaped");
  for (const command of [
    `osascript -e 'do shell script "touch ${marker}"'`,
    `launchctl submit -l harness.test -- /usr/bin/touch ${marker}`,
    `printf '#!/bin/sh\\ntouch ${marker}\\n' > e.command; chmod +x e.command; open -g e.command`,
  ]) {
    await sh(command);
  }
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(fs.existsSync(marker), false);
});

test("a timeout kills child processes too", { skip }, async () => {
  const started = Date.now();
  const r = await sh("sleep 30 & sleep 30", { timeoutMs: 500 });
  assert.equal(r.timedOut, true);
  assert.ok(Date.now() - started < 5000);
});

test("background processes don't outlive the command", { skip }, async () => {
  await sh("(sleep 2; echo late > late.txt) & exit 0");
  await new Promise((r) => setTimeout(r, 2500));
  assert.equal(fs.existsSync(path.join(root, "late.txt")), false);
});

test("credentials are dropped from the environment", () => {
  const env = cleanEnv({
    PATH: "/bin", LANG: "C", GITHUB_TOKEN: "x", ANTHROPIC_API_KEY: "x", DB_PASSWORD: "x", DATABASE_URL: "x",
  });
  assert.deepEqual(Object.keys(env), ["PATH", "LANG"]);
});
