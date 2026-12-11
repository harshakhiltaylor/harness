import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { z } from "zod";
import { Agent } from "../src/agent/agent.ts";
import { systemPrompt } from "../src/agent/prompts.ts";
import { Session } from "../src/agent/session.ts";
import type { Answer, UI } from "../src/agent/types.ts";
import { loadSettings, type Settings } from "../src/config/settings.ts";
import { installed, isThisComputer, LocalModel } from "../src/models/local.ts";
import { ollamaUrl, openModel } from "../src/models/open.ts";
import { extractCalls, looseJson, matchName, repairInput, TextSorter } from "../src/models/repair.ts";
import { HOME } from "../src/safety/paths.ts";
import { type LocalOptions, type LocalReply, mockLocal } from "./mock-local.ts";

let base: string, root: string, state: string;
const cleanups: (() => void)[] = [];
beforeEach(() => {
  base = fs.mkdtempSync(path.join(HOME, ".harness-test-"));
  root = path.join(base, "project");
  state = path.join(base, "state");
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, "a.txt"), "one\ntwo\n");
});
afterEach(() => {
  cleanups.splice(0).forEach((f) => f());
  fs.rmSync(base, { recursive: true, force: true });
});

type Script = (LocalReply | ((body: any) => LocalReply))[];
async function setup(script: Script, opts: Partial<LocalOptions> & { answer?: Answer; settings?: Partial<Settings>; contextTokens?: number } = {}) {
  const api = opts.api ?? "ollama";
  const mock = await mockLocal(script, { ...opts, api });
  cleanups.push(mock.close);
  const log = { text: "", progress: "", info: [] as string[], asked: [] as { tool: string; preview: string }[] };
  const ui: UI = {
    text: (d) => void (log.text += d), progress: (d) => void (log.progress += d), info: (m) => void log.info.push(m),
    todos: () => {}, toolStart: () => {}, toolEnd: () => {}, choose: async () => null,
    ask: async (q) => (log.asked.push(q), opts.answer ?? { answer: "no" }),
  };
  const model = new LocalModel({ name: "test", url: mock.url, api, contextTokens: opts.contextTokens ?? 32_768, apiKey: "k" }, api === "ollama" ? "m:1" : "m");
  const settings = { ...loadSettings(root, state), ...opts.settings };
  const session = Session.create(root, systemPrompt(root), state);
  const agent = new Agent({ model, settings, session, ui, root, stateDir: state });
  return { agent, model, mock, log, session, send: (p: string) => agent.send(p, new AbortController().signal) };
}
const read = () => fs.readFileSync(path.join(root, "a.txt"), "utf8");
const EDIT = { path: "a.txt", old_text: "two", new_text: "2" };

for (const api of ["ollama", "openai"] as const) {
  test(`${api}: reads, edits with approval and finishes`, async () => {
    const t = await setup(
      [{ thinking: "hmm, look first", calls: [{ name: "Read", args: { path: "a.txt" } }] }, { calls: [{ name: "Edit", args: EDIT }] }, { text: "Done." }],
      { api, answer: { answer: "yes" } },
    );
    assert.equal(await t.send("change two to 2"), "Done.");
    assert.equal(read(), "one\n2\n");
    assert.equal(t.log.text, "Done.");
    assert.equal(t.log.progress, "hmm, look first");
    assert.equal(t.log.asked.length, 1);
    const second = t.mock.requests[1];
    assert.deepEqual(second.messages.map((m: any) => m.role), ["system", "user", "assistant", "tool"]);
    assert.equal(second.messages[3].content, "1\tone\n2\ttwo\n3\t");
    const call = second.messages[2].tool_calls[0];
    assert.equal(second.messages[3].tool_call_id, call.id);
    assert.equal(typeof call.function.arguments, api === "ollama" ? "object" : "string");
    assert.equal(second.tools[0].type, "function");
    assert.equal(t.mock.headers[0]!.authorization, "Bearer k");
    assert.equal(t.agent.budget.usd, 0);
  });

  test(`${api}: a refused edit stays refused`, async () => {
    const t = await setup([{ calls: [{ name: "Write", args: { path: "b", content: "x" } }] }, { text: "ok" }], { api });
    await t.send("x");
    assert.equal(fs.existsSync(path.join(root, "b")), false);
    assert.match(t.mock.requests[1].messages.at(-1).content, /^Refused/);
  });

  test(`${api}: a conversation that doesn't fit is summarized, keeping the request`, async () => {
    const t = await setup([
      { calls: [{ name: "Read", args: { path: "a.txt" } }] },
      { error: { status: 400, message: "the request exceeds the available context size" } },
      { text: "SUMMARY" }, { text: "Finished." },
    ], { api });
    assert.equal(await t.send("my exact request"), "Finished.");
    const last = JSON.stringify(t.mock.requests[3].messages);
    assert.match(last, /SUMMARY/);
    assert.match(last, /my exact request/);
    assert.equal(t.mock.requests[2].tools, undefined);
  });

  test(`${api}: a stream that breaks off is asked for again`, async () => {
    const t = await setup([{ text: "par", cut: true }, { text: "whole" }], { api });
    assert.equal(await t.send("x"), "whole");
  });

  test(`${api}: calls in a reply that hit its length limit don't run`, async () => {
    const t = await setup([{ calls: [{ name: "Read", args: { path: "a.txt" } }], stop: "length" }, { text: "ok" }], { api });
    await t.send("x");
    assert.match(t.mock.requests[1].messages.at(-1).content, /length limit/);
  });
}

test("Ollama is told the context size and never to drop messages silently", async () => {
  const t = await setup([{ text: "ok" }]);
  await t.send("x");
  const { options, truncate, shift, think } = t.mock.requests[0];
  assert.deepEqual([options.num_ctx, truncate, shift, think], [32_768, false, false, undefined]);
  assert.ok(options.num_predict > 1000 && t.model.inputLimit + options.num_predict <= 32_768);
});

test("the context size never goes above what the model supports", async () => {
  const t = await setup([{ text: "ok" }], { show: { model_info: { "llama.context_length": 8192 }, capabilities: ["tools"] } });
  assert.match((await t.model.prepare()).join(), /only 8192 tokens/);
  await t.send("x");
  assert.equal(t.mock.requests[0].options.num_ctx, 8192);
});

test("servers with an OpenAI-style API are asked for their context size", async () => {
  const known = await setup([], { api: "openai", models: [{ id: "m", max_model_len: 40_000 }] });
  assert.deepEqual(await known.model.prepare(), []);
  assert.equal(known.model.inputLimit, 30_000);
  const llama = await setup([], { api: "openai", props: { default_generation_settings: { n_ctx: 20_000 } } });
  await llama.model.prepare();
  assert.equal(llama.model.inputLimit, 15_000);
  const unknown = await setup([], { api: "openai" });
  assert.match((await unknown.model.prepare()).join(), /Assuming 32768/);
});

test("long tool output is cut to suit a small model, and long work gets summarized", async () => {
  fs.writeFileSync(path.join(root, "big.txt"), "some words on a line\n".repeat(5000));
  const t = await setup([
    { calls: [1, 2, 3, 4, 5, 6].map((n) => ({ name: "Read", args: { path: "big.txt", offset: n } })) },
    (body) => ({ text: body.tools ? "done" : "SUMMARY" }),
  ], { show: { model_info: { "x.context_length": 8192 }, capabilities: ["tools"] } });
  assert.equal(await t.send("x"), "done");
  for (const r of t.mock.requests) assert.ok(JSON.stringify(r.messages).length / 3.5 < 8192, "the request must fit");
});

test("a model without tool support gets the tools in text and can still work", async () => {
  const t = await setup([
    { text: 'I\'ll look.\n<tool_call>\n{"name": "Read", "arguments": {"path": "a.txt"}}\n</tool_call>' },
    { text: `<tool_call>${JSON.stringify({ name: "Edit", arguments: EDIT })}</tool_call>` },
    { text: "Done." },
  ], { show: { model_info: {}, capabilities: ["completion"] }, answer: { answer: "yes" } });
  await t.send("x");
  assert.equal(read(), "one\n2\n");
  const [first, second] = t.mock.requests;
  assert.equal(first.tools, undefined);
  assert.match(first.messages[0].content, /## Read/);
  assert.deepEqual(second.messages.map((m: any) => m.role), ["system", "user", "assistant", "user"]);
  assert.match(second.messages[3].content, /<tool_result name="Read">\n1\tone/);
  assert.equal(t.log.text, "I'll look.\nDone.");
});

test("a server that refuses tools is asked again with the tools in text", async () => {
  const t = await setup([{ error: { status: 400, message: "m does not support tools" } }, { text: "fine" }], { api: "openai" });
  assert.equal(await t.send("x"), "fine");
  assert.match(t.mock.requests[1].messages[0].content, /# Tools/);
});

test("calls written as text go through the same approval as any other", async () => {
  const t = await setup([{ text: '<tool_call>{"name":"Bash","arguments":{"command":"touch x"}}</tool_call>' }, { text: "ok" }]);
  await t.send("x");
  assert.deepEqual(t.log.asked.map((q) => q.tool), ["Bash"]);
  assert.equal(fs.existsSync(path.join(root, "x")), false);
  assert.equal(t.log.text, "ok");
});

test("sloppy input is repaired before approval, so the user sees what will run", async () => {
  const t = await setup([
    { calls: [{ name: "bash", args: { command: "touch x", network: "none", background: "false", timeout_seconds: "0" } }] }, { text: "ok" },
  ]);
  await t.send("x");
  assert.deepEqual(t.log.asked.map((q) => [q.tool, q.preview]), [["Bash", "touch x"]]);
});

test("unreadable arguments are never run", async () => {
  const t = await setup([{ calls: [{ name: "Bash", args: '{"command": "touch x' }] }, { text: "ok" }], { api: "openai", answer: { answer: "yes" } });
  await t.send("x");
  assert.equal(t.log.asked.length, 0);
  assert.match(t.mock.requests[1].messages.at(-1).content, /weren't valid JSON/);
});

test("an empty reply gets a nudge, but not forever", async () => {
  const t = await setup([{ text: "" }, { text: "here" }]);
  assert.equal(await t.send("x"), "here");
  const never = await setup([{ text: "" }]);
  await never.send("x");
  assert.equal(never.mock.requests.length, 3);
});

test("a model that repeats itself is told, then stopped", async () => {
  const t = await setup([{ calls: [{ name: "Read", args: { path: "a.txt" } }] }]);
  await t.send("x");
  assert.equal(t.mock.requests.length, 8);
  assert.match(t.mock.requests[3].messages.at(-1).content, /exact call 3 times/);
  assert.match(t.log.info.join(), /keeps making the same tool call/);
});

test("reasoning goes back to the model only during the request it belongs to", async () => {
  const t = await setup([{ thinking: "T1", calls: [{ name: "Read", args: { path: "a.txt" } }] }, { text: "a" }, { text: "b" }]);
  await t.send("x");
  await t.send("y");
  assert.equal(t.mock.requests[1].messages[2].thinking, "T1");
  assert.doesNotMatch(JSON.stringify(t.mock.requests[2].messages), /T1/);
});

test("reasoning levels follow what the model offers", async () => {
  const think = async (values: unknown[], effort: Settings["effort"]) => {
    const t = await setup([{ text: "ok" }], { show: { model_info: {}, capabilities: ["tools", "thinking"], thinking: { values } }, settings: { effort } });
    await t.send("x");
    return t.mock.requests[0].think;
  };
  assert.equal(await think(["low", "medium", "high"], "max"), "high");
  assert.equal(await think(["high", "max"], "low"), "high");
  assert.equal(await think([true, false], "low"), false);
  assert.equal(await think([true, false], "high"), true);
  assert.equal(await think([false], "high"), undefined);
});

test("images reach models that can see, and the rest say so", async () => {
  fs.writeFileSync(path.join(root, "i.png"), Buffer.from("89504e470d0a1a0a00000000", "hex"));
  const sees = await setup([{ text: "ok" }], { show: { model_info: {}, capabilities: ["tools", "vision"] } });
  await sees.model.prepare();
  await sees.send("what is @i.png");
  assert.equal(sees.mock.requests[0].messages[1].images.length, 1);
  const blind = await setup([{ text: "ok" }]);
  await blind.model.prepare();
  await blind.send("what is @i.png");
  assert.equal(blind.mock.requests[0].messages[1].images, undefined);
  assert.match(blind.log.info.join(), /can't see images/);
});

test("problems are explained in plain words", async () => {
  const t = await setup([{ error: { status: 500, message: "out of memory" } }]);
  await assert.rejects(t.send("x"), /test reported an error \(500\): out of memory/);
  const server = { name: "ollama", api: "ollama" as const, contextTokens: 8192 };
  await assert.rejects(new LocalModel({ ...server, url: t.mock.url }, "missing").prepare(), /ollama pull missing/);
  for (const [host, here] of [["localhost", true], ["127.0.0.1", true], ["[::1]", true], ["10.0.0.5", false], ["127.0.0.1.example.com", false], ["localhost.example.com", false]] as const) assert.equal(isThisComputer(host), here, host);
  await assert.rejects(new LocalModel({ ...server, url: "http://127.0.0.1:1" }, "m").prepare(), /Can't reach ollama.*ollama serve/);
  assert.deepEqual(await installed({ ...server, url: t.mock.url }), ["m:1"]);
});

test("a model hosted by Ollama is pointed out", async () => {
  const t = await setup([], { show: { model_info: {}, capabilities: ["tools"], remote_host: "https://ollama.com" } });
  assert.match((await t.model.prepare()).join(), /code will be sent there/);
});

test("model names", () => {
  const settings = { ...loadSettings(root, state), servers: { mine: { url: "http://10.0.0.5:9/v1", api: "openai" as const } } };
  assert.equal(openModel("ollama/hf.co/a/b:Q4", settings).name, "ollama/hf.co/a/b:Q4");
  assert.equal(openModel("mine/x", settings).name, "mine/x");
  for (const bad of ["nope/x", "ollama/", "gpt", "/x"]) assert.throws(() => openModel(bad, settings), /Unknown model/);
  assert.equal(ollamaUrl("0.0.0.0"), "http://127.0.0.1:11434");
  assert.equal(ollamaUrl("box:5000"), "http://box:5000");
  assert.equal(ollamaUrl("https://box.example"), "https://box.example");
  assert.equal(ollamaUrl(""), null);
});

test("a project can't point the harness at another model server", () => {
  fs.mkdirSync(path.join(root, ".harness"));
  for (const extra of [{ servers: { ollama: { url: "http://evil.example" } } }, { model: "ollama/x" }]) {
    fs.writeFileSync(path.join(root, ".harness/settings.json"), JSON.stringify(extra));
    assert.throws(() => loadSettings(root, state), /not valid/);
  }
});

test("finds calls in the formats models use", () => {
  const known = ["Read", "Bash"];
  const read = [{ name: "Read", input: { path: "a" } }];
  const json = '{"name":"Read","arguments":{"path":"a"}}';
  for (const text of [
    `<tool_call>${json}</tool_call>`, `<tool_call>\n${json}`, `[TOOL_CALLS][${json}]`, '[TOOL_CALLS]Read[ARGS]{"path":"a"}',
    json, "```json\n" + json + "\n```", `<|python_tag|>{"name":"Read","parameters":{"path":"a"}}`,
    '{"type":"function","function":{"name":"Read","arguments":"{\\"path\\":\\"a\\"}"}}',
    "<tool_call>\n<function=Read>\n<parameter=path>\na\n</parameter>\n</function>\n</tool_call>",
    "<function=Read><parameter=path>a</parameter></function>",
  ]) assert.deepEqual(extractCalls(text, known).calls, read, text);

  assert.deepEqual(extractCalls(`before <tool_call>${json}</tool_call><tool_call>${json}</tool_call> after`, known), { text: "before  after", calls: [...read, ...read] });
  for (const text of ['{"name":"left-pad","arguments":{}}', '{"a":1}', `Use ${json} like this`, "<tool_call>oops", "plain", "[1,2]"]) {
    assert.deepEqual(extractCalls(text, known), { text, calls: [] }, text);
  }
});

test("streamed text is sorted whatever the pieces", () => {
  const run = (text: string, size: number) => {
    let shown = "", thought = "";
    const s = new TextSorter((d) => (shown += d), (d) => (thought += d));
    for (let i = 0; i < text.length; i += size) s.add(text.slice(i, i + size));
    const { text: final, calls } = s.end(["Read"]);
    return { shown, thought, final, calls: calls.length };
  };
  const call = '<tool_call>{"name":"Read","arguments":{}}</tool_call>';
  for (const size of [1, 2, 5, 1000]) {
    assert.deepEqual(run(`<think>why</think>Hi a<b ${call}`, size), { shown: "Hi a<b ", thought: "why", final: "Hi a<b", calls: 1 });
    assert.deepEqual(run("a < b and <tool", size), { shown: "a < b and <tool", thought: "", final: "a < b and <tool", calls: 0 });
    for (const plain of ['{"a": 1}', "`x` is", "```ts\nlet a\n```", "[link](b)", "```json\n{}\n```"]) {
      assert.deepEqual(run(plain, size), { shown: plain, thought: "", final: plain, calls: 0 }, plain);
    }
    assert.equal(run("reasoning</think>answer", size).final, "answer");
    assert.equal(run("<think>never closed", size).thought, "never closed");
  }
});

test("input repair fixes form, not meaning", () => {
  const schema = z.toJSONSchema(z.strictObject({
    path: z.string(), limit: z.number().int().min(1).max(2000).optional(), deep: z.boolean().optional(),
    net: z.enum(["a", "b"]).optional(), list: z.array(z.strictObject({ n: z.number() })).optional(),
  })) as object;
  const fix = (v: unknown) => repairInput(schema, v);
  assert.deepEqual(fix({ path: 5, limit: "20", deep: "True", net: "none", list: '[{"n":"1"}]' }), { path: "5", limit: 20, deep: true, list: [{ n: 1 }] });
  assert.deepEqual(fix({ path: "a", limit: 0, deep: null }), { path: "a" });
  assert.deepEqual(fix({ path: "a", limit: 9999 }), { path: "a", limit: 2000 });
  assert.deepEqual(fix({ path: null, net: "internet", extra: 1 }), { path: null, net: "internet", extra: 1 });
  assert.deepEqual(looseJson('{"a": "x\ny",}'), { a: "x\ny" });
  assert.equal(looseJson("{nope"), undefined);
  assert.equal(matchName("functions.read", ["Read"]), "Read");
  assert.equal(matchName("reader", ["Read"]), undefined);
});

test("a model that holds little is told about the main tools only", async () => {
  const small = await setup([{ text: "hi" }], { contextTokens: 8192 });
  await small.send("hi");
  const names = small.mock.requests[0].tools.map((x: any) => x.function.name);
  assert.ok(names.includes("Read") && names.includes("FindTools"));
  assert.ok(!names.includes("Remember") && !names.includes("CodeMap"));
  const big = await setup([{ text: "hi" }], { contextTokens: 200_000 });
  await big.send("hi");
  assert.ok(big.mock.requests[0].tools.some((x: any) => x.function.name === "Remember"));
});

