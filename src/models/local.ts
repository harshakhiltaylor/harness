// Models running on your own computer: Ollama, and any server with an OpenAI-style API
// such as LM Studio, llama.cpp, Jan or vLLM.
import { randomUUID } from "node:crypto";
import http from "node:http";
import https from "node:https";
import type { Settings } from "../config/settings.ts";
import {
  type Block, estimateTokens, LOCAL_SIGNATURE, type Message, type Model, ModelError, type ModelReply, type ModelRequest, TooLongError, type ToolSpec,
} from "./model.ts";
import { looseJson, matchName, TextSorter } from "./repair.ts";

export interface Server {
  name: string;
  url: string;
  api: "ollama" | "openai";
  apiKey?: string;
  contextTokens: number;
}

const GUIDE = `

When a task needs a tool, call it right away instead of describing what you would do. Use the tool interface; never write a call \
as ordinary text. Look at each result before the next step, and keep going until the task is done. Read a file before you edit it, \
and leave out tool options you don't need.`;

const toolText = (tools: ToolSpec[]) => `

# Tools

To use a tool, end your reply with a block in exactly this form. The result arrives in the next message.

<tool_call>
{"name": "ToolName", "arguments": {"option": "value"}}
</tool_call>

Available tools, with the JSON schema of their arguments:
${tools.map((t) => `\n## ${t.name}\n${t.description}\n${JSON.stringify(t.inputSchema)}`).join("\n")}`;

/**
 * Sends a request with no time limit: loading a model or reading a long prompt can take minutes
 * before the first byte arrives. fetch would give up after five.
 */
function open(server: Server, method: string, route: string, body?: unknown, signal?: AbortSignal): Promise<http.IncomingMessage> {
  const url = new URL(server.url.replace(/\/$/, "") + route);
  const payload = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = (url.protocol === "https:" ? https : http).request(url, {
      method,
      signal,
      headers: {
        ...(payload === undefined ? {} : { "content-type": "application/json", "content-length": Buffer.byteLength(payload) }),
        ...(server.apiKey ? { authorization: `Bearer ${server.apiKey}` } : {}),
      },
    }, resolve);
    req.on("error", (err: NodeJS.ErrnoException) => {
      if (signal?.reason?.name === "TimeoutError") return reject(new ModelError(`${server.name} at ${server.url} didn't answer.`));
      if (signal?.aborted || !["ECONNREFUSED", "ENOTFOUND", "EHOSTUNREACH", "ETIMEDOUT"].includes(err.code ?? "")) return reject(err);
      const hint = server.api === "ollama" ? "Open the Ollama app or run `ollama serve`." : "Start its server, or check the address in your settings.";
      reject(new ModelError(`Can't reach ${server.name} at ${server.url}. ${hint}`));
    });
    req.end(payload);
  });
}

async function readAll(res: http.IncomingMessage): Promise<string> {
  res.setEncoding("utf8");
  let text = "";
  for await (const chunk of res) text += chunk;
  return text;
}

async function* lines(res: http.IncomingMessage): AsyncGenerator<string> {
  res.setEncoding("utf8");
  let rest = "";
  for await (const chunk of res) {
    const parts = (rest + chunk).split(/\r?\n/);
    rest = parts.pop()!;
    yield* parts;
  }
  if (rest) yield rest;
}

/** The message inside an error reply, whose shape differs between servers. */
function errorText(value: any): string {
  const e = value?.error ?? value?.message ?? value?.detail ?? value;
  return typeof e === "string" ? e : (e?.message ?? JSON.stringify(e));
}

const TOO_LONG = /context (length|size|window)|exceed_context|maximum context|prompt is too long|input length/i;

function failure(server: Server, model: string, status: number, message: string): Error {
  if (TOO_LONG.test(message)) return new TooLongError("The conversation doesn't fit in this model's context.");
  if (status === 404 && model) {
    const hint = server.api === "ollama" ? ` Install it with: ollama pull ${model}` : "";
    return new ModelError(`${server.name} has no model named ${model}.${hint}`);
  }
  if (status === 401 || status === 403) return new ModelError(`${server.name} refused access: ${message}`);
  return new ModelError(`${server.name} reported an error${status ? ` (${status})` : ""}: ${message}`);
}

async function call(server: Server, model: string, method: string, route: string, body?: unknown, signal?: AbortSignal) {
  const res = await open(server, method, route, body, signal);
  const status = res.statusCode ?? 0;
  if (status >= 200 && status < 300) return res;
  const text = await readAll(res);
  throw failure(server, model, status, errorText(looseJson(text) ?? text).slice(0, 500));
}

const getJson = async (server: Server, route: string, signal?: AbortSignal): Promise<any> =>
  JSON.parse(await readAll(await call(server, "", "GET", route, undefined, signal)));

/** Names of the models a server offers. */
export async function installed(server: Server): Promise<string[]> {
  const signal = AbortSignal.timeout(2000);
  if (server.api === "ollama") return (await getJson(server, "/api/tags", signal)).models.map((m: any) => m.name);
  return (await getJson(server, "/models", signal)).data.map((m: any) => m.id);
}

/** Turns texts into vectors that are close when the meaning is. */
export async function embed(server: Server, model: string, texts: string[], signal: AbortSignal): Promise<number[][]> {
  const ollama = server.api === "ollama";
  const reply = JSON.parse(await readAll(await call(server, model, "POST", ollama ? "/api/embed" : "/embeddings", { model, input: texts }, signal)));
  const vectors = ollama ? reply.embeddings : reply.data?.map((d: any) => d.embedding);
  if (!Array.isArray(vectors) || !vectors.every((v) => Array.isArray(v) && v.length)) throw new ModelError(`${model} gave no vectors. Is it an embedding model?`);
  return vectors;
}

interface Collected {
  sorter: TextSorter;
  calls: { id?: string; name: string; input: unknown; problem?: string }[];
  thinking: string;
  stop: string;
  promptTokens: number;
  replyTokens: number;
}

export const isThisComputer = (host: string) => host === "localhost" || host === "[::1]" || /^127(\.\d+){3}$/.test(host);

export class LocalModel implements Model {
  readonly name: string;
  readonly ownTools: string[] = [];
  readonly paid = false;
  inputLimit: number;
  seesImages = false;
  private id: string;
  private server: Server;
  private window: number;
  private nativeTools = true;
  /** Ollama's reasoning levels for this model; null if it didn't say. */
  private thinkLevels: (string | boolean)[] | null = null;
  private prepared = false;

  constructor(server: Server, id: string) {
    this.server = server;
    this.id = id;
    this.name = `${server.name}/${id}`;
    this.window = server.contextTokens;
    this.inputLimit = this.window - this.maxReply;
  }

  private get maxReply() {
    return Math.min(16_000, Math.floor(this.window / 4));
  }

  async prepare(): Promise<string[]> {
    const notes: string[] = [];
    const signal = AbortSignal.timeout(10_000);
    if (this.server.api === "ollama") {
      const info = JSON.parse(await readAll(await call(this.server, this.id, "POST", "/api/show", { model: this.id }, signal)));
      const most = Object.entries(info.model_info ?? {}).find(([k]) => k.endsWith(".context_length"))?.[1];
      const remote = info.remote_host || /[:-]cloud$/.test(this.id);
      if (typeof most === "number") this.window = remote ? most : Math.min(most, this.server.contextTokens);
      const can: string[] | undefined = info.capabilities;
      if (can) {
        this.nativeTools = can.includes("tools");
        this.seesImages = can.includes("vision");
      }
      this.thinkLevels = info.thinking?.values ?? null;
      if (remote) notes.push("This model runs on Ollama's servers, not on this computer, so your code will be sent there.");
    } else {
      this.seesImages = true; // these servers don't say; they report an error if the model can't
      const size = await this.reportedWindow(signal);
      if (size) this.window = size;
      else notes.push(`${this.server.name} doesn't report its context size. Assuming ${this.window} tokens (contextTokens in settings).`);
    }
    const host = new URL(this.server.url).hostname;
    if (!isThisComputer(host)) notes.push(`${this.server.name} is at ${host}, not on this computer, so your code will be sent there.`);
    if (!this.nativeTools) notes.push("This model has no built-in tool support. Tools are described to it in text, which works less reliably.");
    if (this.window < 16_000) {
      notes.push(`This model's context is only ${this.window} tokens. Expect frequent summaries; 32000 or more works much better.`);
    }
    this.inputLimit = this.window - this.maxReply;
    this.prepared = true;
    return notes;
  }

  private async reportedWindow(signal: AbortSignal): Promise<number | null> {
    const entry = (await getJson(this.server, "/models", signal)).data?.find((m: any) => m.id === this.id);
    if (!entry) throw new ModelError(`${this.server.name} has no model named ${this.id}.`);
    const base = { ...this.server, url: new URL(this.server.url).origin };
    const sources = [
      async () => entry.max_model_len ?? entry.context_length ?? entry.meta?.n_ctx, // vLLM and others
      async () => (await getJson(base, "/props", signal)).default_generation_settings?.n_ctx, // llama.cpp
      async () => (await getJson(base, `/api/v0/models/${this.id}`, signal)).loaded_context_length, // LM Studio
    ];
    for (const source of sources) {
      const size = await source().catch(() => null);
      if (typeof size === "number" && size > 0) return size;
    }
    return null;
  }

  async complete(r: ModelRequest): Promise<ModelReply> {
    if (!this.prepared) await this.prepare();
    const waiting = setTimeout(() => r.onProgress("(waiting for the model to load or read the conversation)\n"), 5000);
    const heard = () => clearTimeout(waiting);
    const sorter = new TextSorter((s) => (heard(), r.onText(s)), (s) => (heard(), r.onProgress(s)));
    const c: Collected = { sorter, calls: [], thinking: "", stop: "", promptTokens: 0, replyTokens: 0 };
    const think = (s: string) => {
      heard();
      c.thinking += s;
      r.onProgress(s);
    };
    try {
      const send = () => (this.server.api === "ollama" ? this.ollama(r, c, think) : this.openai(r, c, think));
      await send().catch((err) => {
        // The server only says so when asked. Describe the tools in the prompt instead.
        if (!r.useTools || !this.nativeTools || !/support tools|tools? (is|are) not supported|--jinja/i.test(String(err.message))) throw err;
        this.nativeTools = false;
        return send();
      });
    } finally {
      heard();
    }

    const known = r.useTools ? r.tools.map((t) => t.name) : [];
    const { text, calls } = sorter.end(c.calls.length ? [] : known);
    if (!c.calls.length) c.calls = calls;

    const content: Block[] = [];
    const thinking = c.thinking + sorter.thinking;
    if (thinking) content.push({ type: "thinking", thinking, signature: LOCAL_SIGNATURE });
    if (text) content.push({ type: "text", text });
    const unreadable = new Map<string, string>();
    for (const found of r.useTools ? c.calls : []) {
      // Our own ids: some servers repeat theirs or leave them out.
      const id = `toolu_${randomUUID().replaceAll("-", "")}`;
      const ok = found.input !== null && typeof found.input === "object" && !Array.isArray(found.input);
      if (!ok) unreadable.set(id, found.problem ?? "the arguments must be a JSON object");
      content.push({ type: "tool_use", id, name: matchName(found.name, known) ?? found.name, input: ok ? (found.input as object) : {} });
    }

    const size = estimateTokens(this.systemFor(r)) + estimateTokens(r.tools) + estimateTokens(r.messages);
    return {
      content,
      stop: c.stop === "length" ? "max_tokens" : content.some((b) => b.type === "tool_use") ? "tool_use" : "end_turn",
      // Some servers leave out the part of the prompt they had cached.
      tokens: (c.promptTokens > size / 3 ? c.promptTokens : size) + (c.replyTokens || estimateTokens(content)),
      usd: 0,
      unreadable,
    };
  }

  private systemFor(r: ModelRequest) {
    if (!r.useTools) return r.system;
    return r.system + (this.nativeTools ? GUIDE : toolText(r.tools));
  }

  private async ollama(r: ModelRequest, c: Collected, think: (s: string) => void) {
    const messages = this.convert(r).map((m) => ({
      role: m.role,
      content: m.text,
      ...(m.thinking ? { thinking: m.thinking } : {}),
      ...(m.images.length ? { images: m.images.map((i) => i.data) } : {}),
      ...(m.calls.length ? { tool_calls: m.calls.map((t) => ({ id: t.id, function: { name: t.name, arguments: t.input } })) } : {}),
      ...(m.result ? { tool_name: m.result.name, tool_call_id: m.result.id } : {}),
    }));
    const level = this.thinkLevel(r.effort);
    const res = await call(this.server, this.id, "POST", "/api/chat", {
      model: this.id,
      messages,
      stream: true,
      ...(r.useTools && this.nativeTools ? { tools: r.tools.map(openaiTool) } : {}),
      ...(level === undefined ? {} : { think: level }),
      options: { num_ctx: this.window, num_predict: this.maxReply },
      // Report a conversation that doesn't fit. The default silently drops the oldest messages.
      truncate: false,
      shift: false,
    }, r.signal);
    for await (const line of lines(res)) {
      if (!line.trim()) continue;
      const part = JSON.parse(line);
      if (part.error) throw failure(this.server, this.id, 0, errorText(part));
      if (part.message?.thinking) think(part.message.thinking);
      if (part.message?.content) c.sorter.add(part.message.content);
      for (const t of part.message?.tool_calls ?? []) c.calls.push({ name: t.function.name, input: t.function.arguments ?? {} });
      if (part.done) {
        c.stop = part.done_reason ?? "stop";
        c.promptTokens = part.prompt_eval_count ?? 0;
        c.replyTokens = part.eval_count ?? 0;
      }
    }
    if (!c.stop) throw new Error("the reply ended early");
  }

  private async openai(r: ModelRequest, c: Collected, think: (s: string) => void) {
    const messages = this.convert(r).map((m) => {
      if (m.result) return { role: "tool", tool_call_id: m.result.id, content: m.text };
      const images = m.images.map((i) => ({ type: "image_url", image_url: { url: `data:${i.type};base64,${i.data}` } }));
      return {
        role: m.role,
        content: images.length ? [{ type: "text", text: m.text }, ...images] : m.text,
        ...(m.calls.length
          ? { tool_calls: m.calls.map((t) => ({ id: t.id, type: "function", function: { name: t.name, arguments: JSON.stringify(t.input) } })) }
          : {}),
      };
    });
    const res = await call(this.server, this.id, "POST", "/chat/completions", {
      model: this.id,
      messages,
      stream: true,
      stream_options: { include_usage: true },
      max_tokens: this.maxReply,
      ...(r.useTools && this.nativeTools ? { tools: r.tools.map(openaiTool) } : {}),
    }, r.signal);
    const partial: { id?: string; name: string; json: string }[] = [];
    for await (const line of lines(res)) {
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (!data || data === "[DONE]") continue;
      const part = JSON.parse(data);
      if (part.error) throw failure(this.server, this.id, 0, errorText(part));
      if (part.usage) {
        c.promptTokens = part.usage.prompt_tokens ?? 0;
        c.replyTokens = part.usage.completion_tokens ?? 0;
      }
      const choice = part.choices?.[0];
      if (!choice) continue;
      const delta = choice.delta ?? {};
      const reasoning = delta.reasoning_content ?? delta.reasoning;
      if (typeof reasoning === "string" && reasoning) think(reasoning);
      if (delta.content) c.sorter.add(delta.content);
      for (const t of delta.tool_calls ?? []) {
        const isNew = t.id && !partial.some((p) => p.id === t.id);
        const index = t.index ?? (isNew ? partial.length : Math.max(0, partial.length - 1));
        const p = (partial[index] ??= { name: "", json: "" });
        if (t.id) p.id = t.id;
        if (t.function?.name) p.name ||= t.function.name;
        const args = t.function?.arguments;
        if (args) p.json += typeof args === "string" ? args : JSON.stringify(args);
      }
      if (choice.finish_reason) c.stop = choice.finish_reason;
    }
    if (!c.stop) throw new Error("the reply ended early");
    for (const p of partial.filter(Boolean)) {
      c.calls.push({ name: p.name, input: p.json.trim() ? looseJson(p.json) : {}, problem: `the arguments weren't valid JSON: ${p.json.slice(0, 200)}` });
    }
  }

  private thinkLevel(effort: Settings["effort"]): string | boolean | undefined {
    const levels = this.thinkLevels;
    if (!levels || levels.every((l) => l === false)) return undefined;
    const named = levels.filter((l) => typeof l === "string");
    if (!named.length) return levels.includes(false) && effort === "low" ? false : true;
    const order = ["low", "medium", "high", "xhigh", "max"];
    const wanted = order.indexOf(effort);
    // The strongest level that isn't above what was asked for, or else the weakest there is.
    const sorted = named.filter((l) => order.includes(l)).sort((a, b) => order.indexOf(a) - order.indexOf(b));
    return sorted.findLast((l) => order.indexOf(l) <= wanted) ?? sorted[0];
  }

  private convert(r: ModelRequest): Plain[] {
    const out: Plain[] = [{ ...EMPTY, role: "system", text: this.systemFor(r) }];
    const names = new Map<string, string>();
    const isRequest = (m: Message) => m.role === "user" && (typeof m.content === "string" || !m.content.some((b) => b.type === "tool_result"));
    const lastRequest = r.messages.findLastIndex(isRequest);
    r.messages.forEach((m, at) => {
      const blocks: Block[] = typeof m.content === "string" ? [{ type: "text", text: m.content }] : m.content;
      const results: Plain[] = [];
      const main: Plain = { ...EMPTY, role: m.role as Plain["role"], images: [], calls: [] };
      const say = (text: string) => (main.text += (main.text ? "\n\n" : "") + text);
      for (const b of blocks) {
        if (b.type === "text") say(b.text);
        // Models expect to see their reasoning only for the request they're working on.
        else if (b.type === "thinking" && b.signature === LOCAL_SIGNATURE && at > lastRequest) main.thinking += b.thinking;
        else if (b.type === "image" && b.source.type === "base64") {
          if (this.seesImages) main.images.push({ type: b.source.media_type, data: b.source.data });
          else say("[An image was here, but this model can't see images.]");
        } else if (b.type === "tool_use") {
          names.set(b.id, b.name);
          if (this.nativeTools) main.calls.push({ id: b.id, name: b.name, input: b.input });
          else say(`<tool_call>\n${JSON.stringify({ name: b.name, arguments: b.input })}\n</tool_call>`);
        } else if (b.type === "tool_result") {
          const text = typeof b.content === "string" ? b.content : "";
          const name = names.get(b.tool_use_id) ?? "tool";
          if (this.nativeTools) results.push({ ...EMPTY, role: "tool", text, result: { id: b.tool_use_id, name } });
          else say(`<tool_result name="${name}">\n${text}\n</tool_result>`);
        }
      }
      out.push(...results);
      if (!main.text && !main.calls.length && !main.images.length) return;
      const last = out.at(-1)!;
      // Many chat templates insist that user and assistant take turns.
      if (last.role === main.role && !last.calls.length) {
        last.text += `\n\n${main.text}`;
        last.thinking += main.thinking;
        last.images = [...last.images, ...main.images];
        last.calls = main.calls;
      } else out.push(main);
    });
    return out;
  }
}

interface Plain {
  role: "system" | "user" | "assistant" | "tool";
  text: string;
  thinking: string;
  images: { type: string; data: string }[];
  calls: { id: string; name: string; input: unknown }[];
  result?: { id: string; name: string };
}
const EMPTY = { text: "", thinking: "", images: [], calls: [] };

const openaiTool = (t: ToolSpec) => {
  const { $schema: _, ...parameters } = t.inputSchema;
  return { type: "function", function: { name: t.name, description: t.description, parameters } };
};
