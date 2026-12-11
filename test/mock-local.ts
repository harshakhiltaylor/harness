// Stand-ins for local model servers: Ollama's own API, and the OpenAI-style API others use.
import http from "node:http";

export interface LocalReply {
  text?: string;
  /** Milliseconds to wait before answering. */
  delay?: number;
  thinking?: string;
  calls?: { name: string; args: unknown }[];
  stop?: string;
  promptTokens?: number;
  /** Fails with this status instead. */
  error?: { status: number; message: string };
  /** Ends the stream without finishing it. */
  cut?: boolean;
}

export interface LocalOptions {
  api: "ollama" | "openai";
  show?: object;
  models?: object[];
  props?: object;
}

export async function mockLocal(script: (LocalReply | ((body: any) => LocalReply))[], opts: LocalOptions) {
  const requests: any[] = [];
  const headers: http.IncomingHttpHeaders[] = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", async () => {
      const json = (status: number, value: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(value));
      };
      if (req.url === "/api/tags") return json(200, { models: [{ name: "m:1" }] });
      if (req.url === "/v1/models") return json(200, { data: opts.models ?? [{ id: "m" }] });
      if (req.url === "/props" && opts.props) return json(200, opts.props);
      if (req.url === "/api/show") {
        return JSON.parse(raw).model === "missing" ? json(404, { error: "model 'missing' not found" })
          : json(200, opts.show ?? { model_info: { "x.context_length": 131072 }, capabilities: ["completion", "tools"] });
      }
      if (req.url !== "/api/chat" && req.url !== "/v1/chat/completions") return json(404, { error: "no such page" });

      const body = JSON.parse(raw);
      const next = script[Math.min(requests.length, script.length - 1)]!;
      requests.push(body);
      headers.push(req.headers);
      const r = typeof next === "function" ? next(body) : next;
      if (r.error) return json(r.error.status, opts.api === "ollama" ? { error: r.error.message } : { error: { message: r.error.message } });
      if (r.delay) await new Promise((done) => setTimeout(done, r.delay));
      res.writeHead(200);
      // Small pieces, so anything that assumes a tag or a line arrives whole will fail.
      const pieces = (s = "") => s.match(/[\s\S]{1,3}/g) ?? [];
      const out: string[] = [];
      if (opts.api === "ollama") {
        const part = (message: object, rest: object = {}) => out.push(JSON.stringify({ message: { role: "assistant", content: "", ...message }, done: false, ...rest }) + "\n");
        pieces(r.thinking).forEach((thinking) => part({ thinking }));
        pieces(r.text).forEach((content) => part({ content }));
        if (r.calls) part({ tool_calls: r.calls.map((c) => ({ function: { name: c.name, arguments: c.args } })) });
        if (!r.cut) part({}, { done: true, done_reason: r.stop ?? "stop", prompt_eval_count: r.promptTokens, eval_count: 10 });
      } else {
        const part = (delta: object, finish_reason: string | null = null) => out.push(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
        pieces(r.thinking).forEach((reasoning_content) => part({ reasoning_content }));
        pieces(r.text).forEach((content) => part({ content }));
        r.calls?.forEach((c, index) => {
          part({ tool_calls: [{ index, id: `call_${index}`, type: "function", function: { name: c.name, arguments: "" } }] });
          const args = typeof c.args === "string" ? c.args : JSON.stringify(c.args);
          pieces(args).forEach((a) => part({ tool_calls: [{ index, function: { arguments: a } }] }));
        });
        if (!r.cut) {
          part({}, r.stop ?? (r.calls ? "tool_calls" : "stop"));
          out.push(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: r.promptTokens ?? 100, completion_tokens: 10 } })}\n\n`, "data: [DONE]\n\n");
        }
      }
      const all = out.join("");
      for (let i = 0; i < all.length; i += 50) res.write(all.slice(i, i + 50));
      res.end();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return { url: opts.api === "ollama" ? origin : `${origin}/v1`, requests, headers, close: () => server.close() };
}
