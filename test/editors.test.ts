// Use from editors over the Agent Client Protocol, with the real program and a simulated model.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { promptText } from "../src/app/acp.ts";
import { mockApi, type Reply } from "./mock-api.ts";
import { base, cleanups, read, root, state, use } from "./setup.ts";

/** A small editor. It answers permission requests with the kind of option given. */
async function editor(script: (Reply | ((body: any) => Reply))[], answer: (params: any) => string | null = () => "allow_once") {
  const api = await mockApi(script);
  cleanups.push(api.close);
  const child = spawn("node", [path.resolve("src/cli.ts"), "--acp"], {
    cwd: base, env: { ...process.env, HARNESS_HOME: state, ANTHROPIC_API_KEY: "test", ANTHROPIC_BASE_URL: api.url },
  });
  cleanups.push(() => child.kill());
  const updates: any[] = [];
  const permissions: any[] = [];
  const pending = new Map<number, (message: any) => void>();
  const strays: any[] = [];
  const write = (m: object | string) => child.stdin.write(`${typeof m === "string" ? m : JSON.stringify({ jsonrpc: "2.0", ...m })}\n`);
  let rest = "";
  let count = 0;
  child.stdout.on("data", (d) => {
    const lines = (rest + d).split("\n");
    rest = lines.pop()!;
    for (const line of lines) {
      const m = JSON.parse(line); // nothing else may be on stdout
      assert.equal(m.jsonrpc, "2.0");
      if (m.method === "session/update") updates.push(m.params);
      else if (m.method === "session/request_permission") {
        permissions.push(m.params);
        const kind = answer(m.params);
        const option = m.params.options.find((o: any) => o.kind === kind || o.name === kind);
        if (kind !== null) write({ id: m.id, result: { outcome: option ? { outcome: "selected", optionId: option.optionId } : { outcome: kind } } });
      } else if (pending.has(m.id)) pending.get(m.id)!(m);
      else strays.push(m);
    }
  });
  const ask = (method: string, params: object = {}) => new Promise<any>((resolve) => {
    pending.set(++count, resolve);
    write({ id: count, method, params });
  });
  const over = new Promise<number | null>((r) => child.on("close", r));
  const kinds = (kind: string) => updates.filter((u) => u.update.sessionUpdate === kind).map((u) => u.update);
  return { api, ask, write, updates, permissions, strays, kinds, said: () => kinds("agent_message_chunk").map((u) => u.content.text).join(""), end: () => (child.stdin.end(), over) };
}
const start = async (e: Awaited<ReturnType<typeof editor>>) => {
  const hello = await e.ask("initialize", { protocolVersion: 1, clientCapabilities: {} });
  const made = await e.ask("session/new", { cwd: root, mcpServers: [] });
  return { hello: hello.result, made: made.result, sessionId: made.result.sessionId as string };
};
const text = (t: string) => [{ type: "text", text: t }];

test("an editor can start a conversation, approve changes and see them as diffs", async () => {
  const e = await editor([
    { tools: [{ name: "Todo", input: { items: [{ text: "write", status: "in_progress" }] } }, { name: "Write", input: { path: "b.txt", content: "new\n" } }] }, { text: "All **done**." },
  ]);
  const { hello, made, sessionId } = await start(e);
  assert.deepEqual([hello.protocolVersion, hello.agentCapabilities.loadSession, made.modes.currentModeId], [1, true, "default"]);
  const done = await e.ask("session/prompt", { sessionId, prompt: text("write b") });
  assert.equal(done.result.stopReason, "end_turn");
  assert.equal(read("b.txt"), "new\n");
  assert.equal(e.said(), "All **done**.");
  const [call] = e.kinds("tool_call");
  assert.deepEqual([call.kind, call.locations[0].path, call.content[0].type, call.content[0].newText], ["edit", path.join(root, "b.txt"), "diff", "new\n"]);
  assert.equal(e.kinds("tool_call_update").at(-1).status, "completed");
  assert.equal(e.permissions[0].toolCall.toolCallId, e.kinds("tool_call_update").at(-1).toolCallId);
  assert.deepEqual(e.kinds("plan")[0].entries, [{ content: "write", priority: "medium", status: "in_progress" }]);
  assert.ok(e.kinds("usage_update").length > 0);
  const commands = e.kinds("available_commands_update")[0].availableCommands.map((c: any) => c.name);
  assert.ok(commands.includes("diff") && commands.includes("review") && !commands.includes("exit") && !commands.includes("clear"));
  assert.equal(await e.end(), 0);
});

test("only a clear yes from the editor allows something", async () => {
  for (const reply of ["reject_once", "cancelled", "nonsense"]) {
    const e = await editor([use("Write", { path: "b.txt", content: "x" }), { text: "ok" }], () => reply);
    const { sessionId } = await start(e);
    await e.ask("session/prompt", { sessionId, prompt: text("go") });
    assert.equal(fs.existsSync(path.join(root, "b.txt")), false, reply);
    await e.end();
  }
});

test("a request can be cancelled while the editor is asked, and the next one works", async () => {
  const e = await editor([use("Write", { path: "b.txt", content: "x" }), { text: "fine" }], () => null);
  const { sessionId } = await start(e);
  const going = e.ask("session/prompt", { sessionId, prompt: text("go") });
  while (!e.permissions.length) await new Promise((r) => setTimeout(r, 10));
  e.write({ method: "session/cancel", params: { sessionId } });
  assert.equal((await going).result.stopReason, "cancelled");
  assert.equal(fs.existsSync(path.join(root, "b.txt")), false);
  assert.equal((await e.ask("session/prompt", { sessionId, prompt: text("again") })).result.stopReason, "end_turn");
  await e.end();
});

test("commands, modes and options can be used from the editor", async () => {
  const e = await editor([use("Write", { path: "b.txt", content: "x" }), { text: "ok" }, { text: "just text" }]);
  const { sessionId, made } = await start(e);
  assert.deepEqual(made.configOptions.map((o: any) => [o.id, o.currentValue]), [["mode", "default"], ["model", "claude-opus-5-5"], ["effort", "high"]]);
  assert.deepEqual((await e.ask("session/set_mode", { sessionId, modeId: "acceptEdits" })).result, {});
  assert.equal(e.kinds("current_mode_update").at(-1).currentModeId, "acceptEdits");
  await e.ask("session/prompt", { sessionId, prompt: text("go") });
  assert.deepEqual([read("b.txt"), e.permissions.length], ["x", 0]);
  await e.ask("session/prompt", { sessionId, prompt: text("/diff") });
  assert.match(e.said(), /b\.txt/);
  assert.equal(e.api.requests.length, 2);
  await e.ask("session/prompt", { sessionId, prompt: text("/exit") }); // not a command here, so it's for the model
  assert.equal(e.api.requests.length, 3);
  const set = await e.ask("session/set_config_option", { sessionId, configId: "effort", value: "low" });
  assert.equal(set.result.configOptions.find((o: any) => o.id === "effort").currentValue, "low");
  for (const [method, params] of [["session/set_mode", { modeId: "root" }], ["session/set_config_option", { configId: "effort", value: "endless" }], ["session/set_config_option", { configId: "x", value: "y" }]] as const) {
    assert.equal((await e.ask(method, { sessionId, ...params })).error.code, -32602);
  }
  await e.end();
});

test("conversations are listed, opened again with their history, and closed", async () => {
  const first = await editor([use("Read", { path: "a.txt" }), { text: "It says one, two." }]);
  const { sessionId } = await start(first);
  await first.ask("session/prompt", { sessionId, prompt: text("what's in a.txt") });
  await first.end();

  const e = await editor([{ text: "Still two lines." }]);
  await e.ask("initialize", { protocolVersion: 1 });
  const list = (await e.ask("session/list", { cwd: root })).result.sessions;
  assert.deepEqual(list.map((s: any) => [s.sessionId, s.title]), [[sessionId, "what's in a.txt"]]);
  const loaded = await e.ask("session/load", { sessionId, cwd: root, mcpServers: [] });
  assert.equal(loaded.result.modes.currentModeId, "default");
  assert.deepEqual(e.updates.filter((u) => u.sessionId === sessionId).map((u) => u.update.sessionUpdate).slice(0, 4), ["user_message_chunk", "tool_call", "tool_call_update", "agent_message_chunk"]);
  assert.equal(e.kinds("user_message_chunk")[0].content.text, "what's in a.txt");
  await e.ask("session/prompt", { sessionId, prompt: text("sure?") });
  assert.match(JSON.stringify(e.api.requests[0].messages), /It says one, two/);
  assert.deepEqual((await e.ask("session/close", { sessionId })).result, {});
  assert.deepEqual((await e.ask("session/close", { sessionId })).result, {});
  assert.equal((await e.ask("session/prompt", { sessionId, prompt: text("x") })).error.code, -32002);
  for (const id of ["nope", "../../etc/passwd"]) assert.equal((await e.ask("session/load", { sessionId: id, cwd: root, mcpServers: [] })).error.code, -32002);
  await e.end();
});

test("mistakes by the editor get the right errors, and nothing breaks", async () => {
  const e = await editor([{ text: "ok" }]);
  assert.equal((await e.ask("session/new", { cwd: root, mcpServers: [] })).error.code, -32600); // before initialize
  await e.ask("initialize", { protocolVersion: 99 });
  assert.equal((await e.ask("no/such")).error.code, -32601);
  assert.equal((await e.ask("toString")).error.code, -32601);
  assert.equal((await e.ask("session/new", { cwd: "relative", mcpServers: [] })).error.code, -32602);
  assert.equal((await e.ask("session/new", { cwd: "/", mcpServers: [] })).error.code, -32602); // not a place to work in
  e.write("{broken");
  e.write("[]");
  const made = await e.ask("session/new", { cwd: root, mcpServers: [{ type: "sse", name: "old", url: "x", headers: [] }] });
  assert.ok(made.result.sessionId);
  assert.deepEqual(e.strays.map((m) => m.error.code), [-32700, -32600]);
  const image = await e.ask("session/prompt", { sessionId: made.result.sessionId, prompt: [{ type: "image", data: "", mimeType: "image/png" }] });
  assert.equal(image.error.code, -32602);
  await e.end();
});

test("MCP servers given by the editor are used, and an editor that leaves ends the work", async () => {
  const e = await editor([use("mcp__notes__echo", { text: "hi" }), { text: "ok" }, use("Write", { path: "late.txt", content: "x" })]);
  await e.ask("initialize", { protocolVersion: 1 });
  const { result } = await e.ask("session/new", { cwd: root, mcpServers: [{ name: "notes", command: "node", args: [path.resolve("test/mcp-server.ts")], env: [{ name: "GIVEN", value: "1" }] }] });
  await e.ask("session/prompt", { sessionId: result.sessionId, prompt: text("go") });
  assert.match(JSON.stringify(e.api.requests[1].messages), /echo: hi/);
  void e.ask("session/prompt", { sessionId: result.sessionId, prompt: text("more") });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(await e.end(), 0);
});

test("files the editor attaches are named rather than copied, so the usual rules decide", () => {
  const at = (name: string) => pathToFileURL(path.join(root, name)).href;
  assert.equal(promptText([...text("look at"), { type: "resource_link", uri: at("a.txt"), name: "a" }], root), "look at @a.txt");
  assert.equal(promptText([{ type: "resource_link", uri: "file:///etc/hosts", name: "h" }], root), "/etc/hosts");
  assert.match(promptText([{ type: "resource", resource: { uri: at("a.txt"), text: "unsaved" } }], root), /<from-editor place="@a\.txt">\nunsaved\n<\/from-editor>/);
  assert.throws(() => promptText([{ type: "audio" }], root), /audio/);
});
