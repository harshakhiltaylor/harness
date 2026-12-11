// The harness's side of a script or extension: starts it in the sandbox and answers its requests to call tools.
// Nothing it sends is trusted. The worst it can do is ask for a tool call, and those are checked like the model's own.
import fs from "node:fs";
import { type Launched, launchScript } from "../safety/sandbox.ts";

const RUNNER = new URL("./runner.js", import.meta.url);
const MAX_LINE = 20_000_000;
const MAX_LOG = 200_000;
const MAX_CALLS = 1000;

/** Runs a tool for the script. The text it returns is what the script gets; an error is thrown inside the script. */
export type CallTool = (name: string, input: unknown, signal: AbortSignal) => Promise<string>;

type Work =
  | { t: "run"; code: string; args: string }
  | { t: "load"; source: string }
  | { t: "tool" | "command" | "event"; name: string; input: unknown };

interface Running {
  resolve(value: unknown): void;
  reject(err: Error): void;
  callTool: CallTool | null;
  signal: AbortSignal;
  calls: number;
  /** Tool calls it's waiting for. Time spent on those, such as on an approval, doesn't count as its own. */
  pending: number;
  timer: NodeJS.Timeout | undefined;
}

export class ScriptProcess {
  private launched: Launched;
  private running = new Map<number, Running>();
  private nextId = 1;
  private buffer = "";
  private gone: string | null = null;
  private log: (text: string) => void;
  private onUi: (message: object) => void;
  private logged = 0;

  /** @param onUi gets what an extension wants to show. It isn't checked yet. */
  constructor(log: (text: string) => void, onUi: (message: object) => void = () => {}) {
    this.log = log;
    this.onUi = onUi;
    this.launched = launchScript(fs.readFileSync(RUNNER, "utf8"));
    const { child } = this.launched;
    child.stdout!.setEncoding("utf8");
    child.stdout!.on("data", (chunk: string) => this.receive(chunk));
    child.stdin!.on("error", () => {}); // it ended; "close" says so
    child.on("error", (err) => this.end(`couldn't start: ${err.message}`));
    child.on("close", () => this.end("the script's process ended"));
  }

  get alive() {
    return this.gone === null;
  }

  /** @param seconds how long it may compute without waiting for a tool */
  do(work: Work, opts: { signal: AbortSignal; callTool?: CallTool; seconds?: number }): Promise<unknown> {
    const { signal, callTool = null, seconds = 30 } = opts;
    return new Promise((resolve, reject) => {
      if (this.gone !== null) return reject(new Error(this.gone));
      if (signal.aborted) return reject(new Error("interrupted"));
      const id = this.nextId++;
      const stop = () => this.end("interrupted");
      const finish = <T>(f: (value: T) => void) => (value: T) => {
        clearTimeout(running.timer);
        signal.removeEventListener("abort", stop);
        this.running.delete(id);
        f(value);
      };
      const running: Running = { resolve: finish(resolve), reject: finish(reject), callTool, signal, calls: 0, pending: 0, timer: undefined };
      this.running.set(id, running);
      signal.addEventListener("abort", stop, { once: true });
      this.watch(running, seconds);
      this.send({ ...work, id });
    });
  }

  private watch(r: Running, seconds: number) {
    r.timer = setInterval(() => {
      if (r.pending === 0) this.end(`it ran for ${seconds} seconds without calling a tool or finishing`);
    }, seconds * 1000);
  }

  private send(message: object) {
    this.launched.child.stdin!.write(`${JSON.stringify(message)}\n`);
  }

  private receive(chunk: string) {
    this.buffer += chunk;
    if (this.buffer.length > MAX_LINE) return this.end("it returned too much at once");
    const lines = this.buffer.split("\n");
    this.buffer = lines.pop()!;
    for (const line of lines) {
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        continue; // it wrote something of its own to stdout
      }
      if (message && typeof message === "object") this.handle(message);
    }
  }

  private handle(m: { t?: unknown; id?: unknown; from?: unknown; name?: unknown; input?: unknown; ok?: unknown; value?: unknown; text?: unknown }) {
    if (m.t === "log") {
      const text = String(m.text);
      if ((this.logged += text.length) <= MAX_LOG) this.log(text);
    } else if (m.t === "ui") this.onUi(m);
    else if (m.t === "done") {
      const r = this.running.get(m.id as number);
      if (m.ok) r?.resolve(m.value);
      else r?.reject(new Error(String(m.value)));
    } else if (m.t === "call") void this.call(this.running.get(m.from as number), m.id, String(m.name), m.input);
  }

  private async call(r: Running | undefined, id: unknown, name: string, input: unknown) {
    let ok = false;
    let value: string;
    if (!r?.callTool) value = "tools can't be used here";
    else if (++r.calls > MAX_CALLS) value = `this script has made ${MAX_CALLS} calls, which is the most it may`;
    else {
      r.pending++;
      try {
        value = await r.callTool(name, input, r.signal);
        ok = true;
      } catch (err) {
        value = (err as Error).message;
      }
      r.pending--;
      r.timer?.refresh();
    }
    if (this.gone === null) this.send({ t: "result", id, ok, value });
  }

  /** Stops the process. Whatever was still running fails with the reason. */
  end(reason = "stopped") {
    if (this.gone !== null) return;
    this.gone = reason;
    this.launched.kill();
    for (const r of [...this.running.values()]) r.reject(new Error(reason));
  }
}

/** Runs one script from start to finish. */
export async function runScript(
  code: string, opts: { args?: string; callTool: CallTool; signal: AbortSignal; log(text: string): void },
): Promise<unknown> {
  const script = new ScriptProcess(opts.log);
  try {
    return await script.do({ t: "run", code, args: opts.args ?? "" }, opts);
  } finally {
    script.end();
  }
}

/** At most `limit()` pieces of work at once; the rest wait their turn. */
export function queue(limit: () => number) {
  let running = 0;
  const waiting: (() => void)[] = [];
  return async <T>(work: () => Promise<T>): Promise<T> => {
    if (running >= limit()) await new Promise<void>((go) => waiting.push(go));
    else running++;
    try {
      return await work();
    } finally {
      const next = waiting.shift();
      if (next) next(); // takes over this place
      else running--;
    }
  };
}
