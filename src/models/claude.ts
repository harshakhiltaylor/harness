// Claude, through the Anthropic API.
import Anthropic from "@anthropic-ai/sdk";
import { type ClaudeModel, PRICES } from "../config/settings.ts";
import type { WebAccess } from "../safety/permissions.ts";
import { LOCAL_SIGNATURE, type Message, type Model, type ModelReply, type ModelRequest, type ToolSpec } from "./model.ts";

const toolParam = (t: ToolSpec): Anthropic.Beta.BetaTool => ({
  name: t.name,
  description: t.description,
  input_schema: t.inputSchema as Anthropic.Beta.BetaTool["input_schema"],
  // Streams large inputs as they're written. The API then skips validation, so only for tools whose schema we check.
  ...(t.checked ? { eager_input_streaming: true } : {}),
});

// Run by the API itself. "direct" keeps them simple calls, without the API's code execution.
function webTools({ search, fetch, blocked }: WebAccess): Anthropic.Beta.BetaToolUnion[] {
  const limits = { max_uses: 8, allowed_callers: ["direct" as const], ...(blocked.length ? { blocked_domains: blocked } : {}) };
  return [
    ...(search ? [{ type: "web_search_20260318" as const, name: "web_search" as const, ...limits }] : []),
    ...(fetch ? [{ type: "web_fetch_20260318" as const, name: "web_fetch" as const, max_content_tokens: 30_000, ...limits }] : []),
  ];
}
const WEB_SEARCH_USD = 0.01;

/** Leaves out reasoning written by a local model earlier in the conversation. */
function withoutLocalReasoning(messages: Message[]): Message[] {
  return messages.flatMap((m) => {
    if (typeof m.content === "string") return [m];
    const content = m.content.filter((b) => b.type !== "thinking" || b.signature !== LOCAL_SIGNATURE);
    if (content.length === m.content.length) return [m];
    return content.length ? [{ ...m, content }] : [];
  });
}

export class Claude implements Model {
  readonly name: ClaudeModel;
  readonly inputLimit = 900_000;
  readonly seesImages = true;
  readonly paid = true;
  readonly ownTools: string[];
  private web: Anthropic.Beta.BetaToolUnion[];
  private client: Anthropic;

  constructor(name: ClaudeModel, web: WebAccess, client = new Anthropic()) {
    this.name = name;
    this.web = webTools(web);
    this.client = client;
    this.ownTools = [...(web.search ? ["web_search"] : []), ...(web.fetch ? ["web_fetch"] : [])];
  }

  prepare = async () => [];

  /** Asks the API about the model, which costs nothing. Throws if the credentials or the connection don't work. */
  async test(signal: AbortSignal) {
    await this.client.beta.models.retrieve(this.name, {}, { signal });
  }

  async complete(r: ModelRequest): Promise<ModelReply> {
    const stream = this.client.beta.messages.stream(
      {
        model: this.name,
        max_tokens: 64_000,
        system: r.system,
        tools: [...r.tools.map(toolParam), ...this.web],
        tool_choice: { type: r.useTools ? "auto" : "none" },
        messages: withoutLocalReasoning(r.messages),
        thinking: { type: "adaptive", display: "updates" },
        output_config: { effort: r.effort },
        cache_control: { type: "ephemeral" },
        // If a safety check declines the request, let the API retry it on another model.
        fallbacks: "default",
        betas: ["server-side-fallback-2026-07-01", "thinking-display-updates-2026-08-18"],
      },
      { signal: r.signal },
    );
    stream.on("text", r.onText);
    stream.on("thinking", r.onProgress);
    const reply = await stream.finalMessage();
    const u = reply.usage;
    const price = PRICES[this.name];
    const written = u.cache_creation_input_tokens ?? 0;
    const cached = u.cache_read_input_tokens ?? 0;
    return {
      content: reply.content,
      stop: reply.stop_reason ?? "end_turn",
      refusal: reply.stop_details?.explanation ?? undefined,
      tokens: u.input_tokens + written + cached + u.output_tokens,
      usd:
        (u.server_tool_use?.web_search_requests ?? 0) * WEB_SEARCH_USD +
        (u.input_tokens * price.input + written * price.input * 1.25 + cached * price.cacheRead + u.output_tokens * price.output) / 1e6,
    };
  }
}
