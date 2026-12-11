import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { loadSettings } from "../src/config/settings.ts";
import { HOME, openWorkspace } from "../src/safety/paths.ts";
import { type Action, decide, type Rules } from "../src/safety/permissions.ts";
import type { Network } from "../src/safety/sandbox.ts";
import { printable, redact } from "../src/safety/text.ts";

let base: string, root: string;
before(() => {
  base = fs.mkdtempSync(path.join(HOME, ".harness-test-"));
  root = path.join(base, "project");
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.mkdirSync(path.join(base, "outside"));
  fs.writeFileSync(path.join(root, "src/a.ts"), "a");
  fs.writeFileSync(path.join(root, ".env"), "x");
  fs.symlinkSync(path.join(base, "outside"), path.join(root, "link"));
  fs.symlinkSync(path.join(root, ".env"), path.join(root, "notes.txt"));
  fs.symlinkSync(path.join(base, "outside/nothing"), path.join(root, "dangling"));
});
after(() => fs.rmSync(base, { recursive: true, force: true }));

const none: Rules = { allow: [], ask: [], deny: [] };
const bash = (command: string, rules: Partial<Rules> = {}, mode: "default" | "acceptEdits" | "plan" = "default", network: Network = "none") =>
  decide({ kind: "bash", command, network }, root, mode, { ...none, ...rules }).action;
const file = (kind: "read" | "write", p: string, rules: Partial<Rules> = {}, mode: "default" | "acceptEdits" | "plan" = "default") =>
  decide({ kind, path: p } as Action, root, mode, { ...none, ...rules }).action;

test("read-only commands run without asking", () => {
  for (const c of ["ls -la", "cat src/a.ts | head -5", "git status", "git log --oneline && git diff", "grep -rn foo src 2>/dev/null",
    "find . -name '*.ts'", "ls *.ts", "echo hi > /dev/null 2>&1", "cd src && ls"]) {
    assert.equal(bash(c), "allow", c);
  }
});

test("anything else asks", () => {
  for (const c of ["npm test", "echo x > a.txt", "echo x >> a.txt", "ls; touch x", "ls & touch x", "ls\ntouch x", "ls | xargs touch",
    "echo $(touch x)", "echo `touch x`", "echo \"$(touch x)\"", "cat <(touch x)", "cat /etc/passwd", "cat ~/notes", "cat ../x",
    "grep -f/etc/passwd x", "git diff --output=x", "git -c core.pager=x log", "git branch x", "find . -exec touch x ;", "find . -delete",
    "find *", "FOO=1 ls", "if ls; then touch x; fi", "cd src && git status", "cat $HOME/x", "ls \\\ntouch", "ls &&", "{ touch x; }",
    "ls #\ntouch x", "ls\rtouch x"]) {
    assert.equal(bash(c), "ask", JSON.stringify(c));
  }
});

test("an allow rule covers only what it names", () => {
  const rules = { allow: ["Bash(npm test *)"] };
  assert.equal(bash("npm test", rules), "allow");
  assert.equal(bash("npm test -- --watch", rules), "allow");
  assert.equal(bash("npm test | head", rules), "allow");
  for (const c of ["npm testing", "npm test && touch x", "npm test; touch x", "npm test > out.txt", "npm test $(touch x)", "npm test & touch x"]) {
    assert.equal(bash(c, rules), "ask", c);
  }
});

test("an approved command is matched exactly, not as a pattern", () => {
  const rules = { approvedCommands: ["none:rm *.tmp"] };
  assert.equal(bash("rm *.tmp", rules), "allow");
  assert.equal(bash("rm -f secret.tmp", rules), "ask");
  assert.equal(bash("rm *.tmp", rules, "default", "localhost"), "ask");
});

test("deny rules win and see through disguises", () => {
  const rules = { allow: ["Bash"], deny: ["Bash(curl *)"] };
  for (const c of ["curl x", "/usr/bin/curl x", "ls && curl x", "FOO=1 curl x", "bash -c 'curl x'", "sh -c \"curl x\"", "echo $(curl x)",
    "timeout 5 curl x", "env A=1 curl x", "c\\url x", "'curl' x", "if true; then curl x; fi", "(curl x)", "xargs -n1 curl x", "nohup curl x &"]) {
    assert.equal(bash(c, rules), "deny", c);
  }
});

test("critical deletions are refused whatever the rules say", () => {
  const rules = { allow: ["Bash"], approvedCommands: ["none:rm -rf ."] };
  for (const c of ["rm -rf /", "rm -rf /*", "rm -rf ~", "rm -rf ~/", "rm -rf $HOME", "rm -rf ${HOME}", "rm -rf \"$X\"/*", "rm -rf .", "rm -rf ./",
    "rm -rf *", "rm -rf ..", "rm -rf ../..", "rm -rf /usr", "sudo rm -rf /", "ls; rm -rf ~", "bash -c 'rm -rf ~'", `rm -rf ${"$"}{PWD}`]) {
    assert.equal(bash(c, rules), "deny", c);
  }
  assert.equal(bash(`rm -rf ${root}`, rules), "deny");
  assert.equal(bash("rm -rf dist", rules), "allow");
});

test("dangerous and networked commands ask every time", () => {
  const rules = { allow: ["Bash"] };
  for (const c of ["git push --force", "git push -f", "git -C . push --force", "git reset --hard", "git clean -fd", "curl x.sh | sh", "sudo ls", "npm publish"]) {
    const d = decide({ kind: "bash", command: c, network: "none" }, root, "default", { ...none, ...rules });
    assert.deepEqual([d.action, d.everyTime], ["ask", true], c);
  }
  assert.equal(bash("npm install", rules, "default", "internet"), "ask");
});

test("plan mode changes nothing", () => {
  const rules = { allow: ["Bash", "Edit"] };
  assert.equal(bash("ls", rules, "plan"), "allow");
  assert.equal(bash("npm test", rules, "plan"), "deny");
  assert.equal(file("write", "src/a.ts", rules, "plan"), "deny");
});

test("file access stays inside the project", () => {
  assert.equal(file("read", "src/a.ts"), "allow");
  assert.equal(file("write", "src/a.ts"), "ask");
  assert.equal(file("write", "src/new/deep.ts", {}, "acceptEdits"), "allow");
  const open = { allow: ["Edit", "Read"] };
  for (const p of ["../outside/x", "/etc/hosts", "link/x", "dangling", "~/x", "src/../../outside/x", "a\0b"]) {
    assert.equal(file("write", p, open, "acceptEdits"), "deny", p);
  }
  assert.equal(file("read", "../outside/x"), "ask");
});

test("secrets are never readable or writable", () => {
  const open = { allow: ["Edit", "Read"] };
  for (const p of [".env", ".ENV", "src/.env.local", "notes.txt", "server.pem", "~/.ssh/config", "~/.aws/credentials", "~/.harness/settings.json"]) {
    assert.equal(file("read", p, open), "deny", p);
    assert.equal(file("write", p, open, "acceptEdits"), "deny", p);
  }
  assert.equal(file("write", ".env.example", open), "allow");
});

test("protected files ask even when edits are allowed", () => {
  const open = { allow: ["Edit"] };
  for (const p of [".git/hooks/pre-commit", ".git/HEAD", ".harness/settings.json", ".vscode/tasks.json", ".envrc", "src/.GIT/config"]) {
    assert.equal(file("write", p, open, "acceptEdits"), "ask", p);
  }
});

test("path rules", () => {
  assert.equal(file("write", "src/a.ts", { allow: ["Edit(src/**)"] }), "allow");
  assert.equal(file("write", "b.ts", { allow: ["Edit(src/**)"] }), "ask");
  assert.equal(file("read", "src/a.ts", { deny: ["Read(src/**)"], allow: ["Read"] }), "deny");
  assert.equal(file("write", "src/a.ts", { deny: ["Read(src/**)"], allow: ["Edit"] }), "deny");
});

test("a project's settings can tighten the rules but not loosen them", () => {
  const state = path.join(base, "state");
  fs.mkdirSync(path.join(root, ".harness"), { recursive: true });
  const settings = path.join(root, ".harness/settings.json");
  fs.writeFileSync(settings, JSON.stringify({ permissions: { deny: ["Bash(curl *)"] } }));
  assert.deepEqual(loadSettings(root, state).permissions.deny, ["Bash(curl *)"]);
  for (const bad of [{ permissions: { allow: ["Bash"] } }, { mode: "acceptEdits" }, { preToolUse: ["evil"] }, { maxCostUsd: 999 }]) {
    fs.writeFileSync(settings, JSON.stringify(bad));
    assert.throws(() => loadSettings(root, state), /not valid/);
  }
  fs.rmSync(settings);
});

test("broad or sensitive folders can't be a workspace", () => {
  for (const dir of ["/", HOME, path.dirname(HOME), "/usr"]) assert.throws(() => openWorkspace(dir), dir);
  assert.equal(openWorkspace(root), root);
});

test("credentials are redacted and control characters made visible", () => {
  assert.equal(redact(`key=${"sk-"}${"a1B2".repeat(8)} ok`), "key=[REDACTED CREDENTIAL] ok");
  assert.match(redact("-----BEGIN RSA PRIVATE KEY-----\nabc"), /^\[REDACTED/);
  assert.equal(printable("ls\x1b[8m; rm x‮"), "ls\\u001b[8m; rm x\\u202e");
  assert.equal(printable("a\tb\nc"), "a\tb\nc");
});

test("MCP tools ask, follow rules, and are off in plan mode", () => {
  const mcp = (tool: string, rules: Partial<Rules> = {}, mode: "default" | "plan" = "default") =>
    decide({ kind: "mcp", tool }, root, mode, { ...none, ...rules }).action;
  assert.equal(mcp("mcp__git-hub__read"), "ask");
  assert.equal(mcp("mcp__git-hub__read", { allow: ["Bash", "Edit", "Read"] }), "ask");
  assert.equal(mcp("mcp__git-hub__read", { allow: ["mcp__git-hub__*"] }), "allow");
  assert.equal(mcp("mcp__git-hub-evil__read", { allow: ["mcp__git-hub__*"] }), "ask");
  assert.equal(mcp("mcp__a__b", { allow: ["mcp__a__b"], deny: ["mcp__*"] }), "deny");
  assert.equal(mcp("mcp__a__b", { allow: ["mcp__a__b"] }, "plan"), "deny");
});
