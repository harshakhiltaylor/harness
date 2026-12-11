// A stand-in for the Messages API: replies with a script and records what it was sent.
import http from "node:http";

export interface Reply {
  text?: string;
  tools?: { name: string; input: unknown }[];
  /** Blocks sent as they are, such as web searches the API ran itself. */
  raw?: object[];
  searches?: number;
  stop?: string;
  inputTokens?: number;
  outputTokens?: number;
  /** Milliseconds to wait before answering, and what to do then. */
  delay?: number;
  after?: () => void;
}

export async function mockApi(script: (Reply | ((body: any) => Reply))[]) {
  const requests: any[] = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", async () => {
      if (req.method === "GET") { // a question about a model
        const ok = [req.headers["x-api-key"], req.headers.authorization].some((h) => /^(Bearer )?test$/.test(String(h)));
        res.writeHead(ok ? 200 : 401, { "content-type": "application/json" });
        return res.end(JSON.stringify(ok ? { type: "model", id: "m" } : { type: "error", error: { type: "authentication_error", message: "no" } }));
      }
      const body = JSON.parse(raw);
      const next = script[Math.min(requests.length, script.length - 1)]!;
      requests.push(body);
      const reply = typeof next === "function" ? next(body) : next;
      if (reply.delay) await new Promise((r) => setTimeout(r, reply.delay));
      reply.after?.();
      const send = (type: string, data: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
      res.writeHead(200, { "content-type": "text/event-stream" });
      send("message_start", {
        message: {
          id: `msg_${requests.length}`, type: "message", role: "assistant", model: body.model, content: [],
          stop_reason: null, stop_sequence: null, usage: { input_tokens: reply.inputTokens ?? 100, output_tokens: 1 },
        },
      });
      let index = 0;
      const block = (content_block: object, delta: object) => {
        send("content_block_start", { index, content_block });
        send("content_block_delta", { index, delta });
        send("content_block_stop", { index: index++ });
      };
      if (reply.text) block({ type: "text", text: "" }, { type: "text_delta", text: reply.text });
      for (const content_block of reply.raw ?? []) {
        send("content_block_start", { index, content_block });
        send("content_block_stop", { index: index++ });
      }
      for (const tool of reply.tools ?? []) {
        block(
          { type: "tool_use", id: `toolu_${requests.length}_${index}`, name: tool.name, input: {} },
          { type: "input_json_delta", partial_json: JSON.stringify(tool.input) },
        );
      }
      send("message_delta", {
        delta: { stop_reason: reply.stop ?? (reply.tools ? "tool_use" : "end_turn"), stop_sequence: null },
        usage: {
          output_tokens: reply.outputTokens ?? 10,
          ...(reply.searches ? { server_tool_use: { web_search_requests: reply.searches, web_fetch_requests: 0 } } : {}),
        },
      });
      send("message_stop", {});
      res.end();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return { url, requests, close: () => server.close() };
}
