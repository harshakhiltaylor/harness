// Runs inside the sandbox, in its own process. It can compute, and ask the harness to call tools. Nothing else.
// The harness passes this file's text to Node, so it can't import anything of ours.
import { stripTypeScriptTypes } from "node:module";
import { createInterface } from "node:readline";

const write = process.stdout.write.bind(process.stdout);
const send = (message) => write(`${JSON.stringify(message)}\n`);
const show = (v) => (typeof v === "string" ? v : v instanceof Error ? String(v.stack ?? v) : (JSON.stringify(v, null, 2) ?? String(v)));
const log = (...values) => send({ t: "log", text: values.map(show).join(" ") });
for (const name of ["log", "info", "warn", "error", "debug"]) console[name] = log;
process.on("unhandledRejection", (err) => log("Unhandled:", err));

const waiting = new Map();
let calls = 0;
/** Asks the harness to run a tool on behalf of piece of work number `from`. */
const call = (from, name, input) =>
  new Promise((resolve, reject) => {
    const id = ++calls;
    waiting.set(id, { resolve, reject });
    send({ t: "call", id, from, name, input: input ?? {} });
  });

const toolsFor = (from) =>
  new Proxy({}, { get: (_, name) => (typeof name === "string" && name !== "then" ? (input) => call(from, name, input) : undefined) });

/** Runs fn for every item at once. Waits for all of them, even if one fails. */
async function parallel(items, fn = (f) => f()) {
  const results = await Promise.allSettled(items.map((item, i) => fn(item, i)));
  const failed = results.find((r) => r.status === "rejected");
  if (failed) throw failed.reason;
  return results.map((r) => r.value);
}

const helpers = (from) => {
  const tools = toolsFor(from);
  const agent = async (prompt, { type = "explore", description, schema, worktree } = {}) => {
    const report = await tools.Agent({ type, prompt, description: description ?? prompt.slice(0, 60), ...(schema ? { schema } : {}), ...(worktree ? { worktree } : {}) });
    return schema ? JSON.parse(report) : report;
  };
  return { tools, agent, parallel, log };
};

// What an extension registers.
const extension = { tools: new Map(), commands: new Map(), events: new Map(), keys: new Map() };

const work = {
  async run({ id, code, args }) {
    const AsyncFunction = (async () => {}).constructor;
    const given = { ...helpers(id), args };
    return new AsyncFunction(...Object.keys(given), code)(...Object.values(given));
  },
  async load({ source }) {
    const code = stripTypeScriptTypes(source);
    const { default: setup } = await import(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`);
    if (typeof setup !== "function") throw new Error("an extension has to export a default function");
    await setup({
      tool: ({ name, description, input, run }) => extension.tools.set(name, { description, input, run }),
      command: (name, about, run) => extension.commands.set(name, { about, run }),
      key: (key, command) => extension.keys.set(key, command),
      status: (text) => send({ t: "ui", status: show(text ?? "") }),
      panel: (lines) => send({ t: "ui", panel: (lines ?? []).map((l) => (l && typeof l === "object" ? { text: show(l.text), style: l.style } : { text: show(l) })) }),
      on: (event, run) => extension.events.set(event, [...(extension.events.get(event) ?? []), run]),
    });
    return {
      tools: [...extension.tools].map(([name, t]) => ({ name, description: t.description, input: t.input })),
      commands: [...extension.commands].map(([name, c]) => ({ name, about: c.about })),
      events: [...extension.events.keys()],
      keys: [...extension.keys].map(([key, command]) => ({ key, command })),
    };
  },
  tool: ({ id, name, input }) => extension.tools.get(name).run(input, helpers(id)),
  command: ({ id, name, input }) => extension.commands.get(name).run(input, helpers(id)),
  async event({ name, input }) {
    const added = [];
    for (const run of extension.events.get(name) ?? []) {
      const result = await run(input);
      if (typeof result === "string" && result) return { problem: result, output: added.join("\n") };
      if (result?.add) added.push(String(result.add));
    }
    return { problem: null, output: added.join("\n") };
  },
};

createInterface({ input: process.stdin }).on("line", async (line) => {
  const message = JSON.parse(line);
  if (message.t === "result") {
    const { resolve, reject } = waiting.get(message.id);
    waiting.delete(message.id);
    return message.ok ? resolve(message.value) : reject(new Error(message.value));
  }
  try {
    send({ t: "done", id: message.id, ok: true, value: await work[message.t](message) });
  } catch (err) {
    send({ t: "done", id: message.id, ok: false, value: String(err?.message ?? err) });
  }
}).on("close", () => process.exit());
