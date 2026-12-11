// The interface for other programs: one JSON object a line, commands on stdin and events on stdout.
import readline from "node:readline";
import { z } from "zod";
import type { Answer, UI } from "../agent/types.ts";
import type { Frontend, Host, Typed } from "./frontend.ts";
import { Theme } from "./theme.ts";

const Incoming = z.discriminatedUnion("type", [
  /** A request to the model, whatever it looks like. While the model works, it reaches it with the next results. */
  z.strictObject({ type: z.literal("prompt"), text: z.string().min(1) }),
  /** A /command. */
  z.strictObject({ type: z.literal("command"), text: z.string().startsWith("/") }),
  z.strictObject({ type: z.literal("interrupt") }),
  /** The reply to an "ask", "choose" or "pick" event. */
  z.strictObject({ type: z.literal("answer"), id: z.number(), value: z.union([z.string(), z.number(), z.null()]), note: z.string().optional() }),
  z.strictObject({ type: z.literal("status") }),
]);
type Reply = { value: string | number | null; note?: string | undefined };

/** The agent's events, as --output stream-json and --rpc send them. */
export const jsonEvents = (event: (type: string, data: object) => void): Omit<UI, "choose" | "ask"> => ({
  text: (text) => event("text", { text }),
  progress: (text) => event("progress", { text }),
  info: (message) => event("notice", { message }),
  todos: (items) => event("todos", { items }),
  toolStart: ({ input: _, ...call }) => event("tool_start", call),
  toolEnd: ({ id, name, agent }, ok, output) => event("tool_end", { id, name, agent, ok, output }),
});

export function rpcFrontend(host: Host, input: NodeJS.ReadableStream, write: (line: string) => void): Frontend {
  const event = (type: string, data: object = {}) => write(JSON.stringify({ type, ...data }));
  const questions = new Map<number, (reply: Reply | null) => void>();
  let questionCount = 0;
  let waiting: ((line: Typed | null) => void) | null = null;
  let working: Parameters<Frontend["busy"]>[0] = null;
  let ended = false;
  let shown = JSON.stringify({ status: [], panels: [] });
  const queue: Typed[] = [];

  const deliver = (line: Typed) => {
    if (working) return working.typed(line);
    if (!waiting) return void queue.push(line);
    waiting(line);
  };

  const lines = readline.createInterface({ input });
  lines.on("line", (line) => {
    if (!line.trim()) return;
    let message: z.infer<typeof Incoming>;
    try {
      message = Incoming.parse(JSON.parse(line));
    } catch (err) {
      return event("error", { message: err instanceof z.ZodError ? z.prettifyError(err) : `This isn't JSON: ${(err as Error).message}` });
    }
    if (message.type === "prompt") deliver({ request: message.text });
    else if (message.type === "command") deliver(message.text);
    else if (message.type === "interrupt") working?.interrupt();
    else if (message.type === "status") event("status", host.status());
    else {
      const answer = questions.get(message.id);
      if (!answer) return event("error", { message: `No question ${message.id} is open.` });
      answer(message);
    }
  });
  // The other program is gone: nobody is left to answer, so stop.
  lines.on("close", () => {
    ended = true;
    for (const answer of [...questions.values()]) answer(null);
    working?.interrupt();
    waiting?.(null);
  });

  /** Sends a question and waits for its answer. Null if it was interrupted or nobody is there. */
  const question = (type: string, data: object, signal?: AbortSignal) =>
    new Promise<Reply | null>((resolve) => {
      if (ended || signal?.aborted) return resolve(null);
      const id = ++questionCount;
      const done = (reply: Reply | null) => {
        signal?.removeEventListener("abort", cancel);
        if (questions.delete(id) && !reply) event("question_closed", { id });
        resolve(reply);
      };
      const cancel = () => done(null);
      signal?.addEventListener("abort", cancel, { once: true });
      questions.set(id, done);
      event(type, { ...data, id });
    });

  return {
    theme: new Theme("plain"),
    ui: {
      ...jsonEvents(event),
      async choose(q, signal) {
        const value = (await question("choose", q, signal))?.value ?? null;
        return typeof value === "number" ? (q.options[value] ?? null) : value;
      },
      async ask(q, signal): Promise<Answer> {
        const reply = await question("ask", q, signal);
        if (!reply) return { answer: "no", note: "interrupted" };
        // Anything that isn't clearly a yes is a no.
        const answer = reply.value === "yes" || (reply.value === "always" && q.canAlways) ? reply.value : "no";
        return { answer, ...(reply.note ? { note: reply.note } : {}) } as Answer;
      },
    },
    print: (text) => event("output", { text }),
    result: (text) => event("output", { text }),
    welcome: (about) => event("ready", about),
    read(signal) {
      if (ended) return Promise.resolve(null);
      const next = queue.shift();
      if (next !== undefined) return Promise.resolve(next);
      if (signal.aborted) return Promise.resolve("");
      event("idle", host.status());
      return new Promise((resolve) => {
        const done = (line: Typed | null) => {
          waiting = null;
          signal.removeEventListener("abort", due);
          resolve(line);
        };
        const due = () => done("");
        waiting = done;
        signal.addEventListener("abort", due, { once: true });
      });
    },
    async pick(text, options) {
      const value = (await question("pick", { question: text, options }))?.value;
      return typeof value === "number" && Number.isInteger(value) && options[value] !== undefined ? value : null;
    },
    busy(work) {
      working = work;
      if (work) event("working");
      if (work && ended) work.interrupt();
    },
    refresh() {
      const { status, panels } = host.extras();
      const now = JSON.stringify({ status, panels });
      if (now !== shown) event("extensions", { status, panels });
      shown = now;
    },
    toggleVim() {
      throw new Error("Vim keys need the full interface.");
    },
    close: () => lines.close(),
  };
}
