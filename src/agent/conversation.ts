// Reading, shortening and exporting a conversation.
import type Anthropic from "@anthropic-ai/sdk";
import { type Block, estimateTokens, type Message } from "../models/model.ts";
import { clip } from "../safety/text.ts";

export const textOf = (content: Message["content"]) =>
  typeof content === "string" ? content : content.map((b) => (b.type === "text" ? b.text : "")).join("");

/** Shortens old tool output, then drops old messages, until the conversation fits. Only for what's sent; the history stays. */
export function fit(messages: Message[], limit: number): Message[] {
  const cut = (value: unknown, max: number): any =>
    typeof value === "string" ? clip(value, max)
      : Array.isArray(value) ? value.map((v) => cut(v, max))
      : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, cut(v, max)]))
      : value;
  for (const max of [8000, 3000, 1000, 300]) {
    if (estimateTokens(messages) <= limit) return messages;
    messages = messages.map((m) => ({
      ...m,
      content: typeof m.content === "string" ? clip(m.content, max * 2) : m.content.flatMap((b): Block[] => {
        if (b.type === "tool_result" || b.type === "text") return [cut(b, max)];
        if (b.type === "tool_use") return [{ ...b, input: cut(b.input, max) }];
        return b.type === "image" ? [{ type: "text", text: "[image left out to save space]" }] : [];
      }),
    })).filter((m) => m.content.length > 0);
  }
  const startsWithResult = (m?: Message) => Array.isArray(m?.content) && m.content.some((b) => b.type === "tool_result");
  while (messages.length > 3 && estimateTokens(messages) > limit) {
    // The first message holds the request. Results go together with the call they answer.
    messages = [messages[0]!, ...messages.slice(startsWithResult(messages[2]) ? 3 : 2)];
  }
  return messages;
}

const TAKEN_OUT = "[harness] Output taken out to save room";

/**
 * Takes long output of tool calls before `keepFrom` out of the conversation for good. The calls stay, so the model knows
 * what it did and can run one again. Returns the new messages, about how many tokens that frees, and the calls concerned.
 */
export function pruned(messages: Message[], keepFrom: number, longer = 2000): { messages: Message[]; freed: number; calls: Block[] } {
  const callsById = new Map<string, Anthropic.Beta.BetaToolUseBlockParam>();
  const calls: Block[] = [];
  let freed = 0;
  const result = messages.map((m, i) => {
    if (typeof m.content === "string") return m;
    for (const b of m.content) if (b.type === "tool_use") callsById.set(b.id, b);
    if (i >= keepFrom || m.role !== "user") return m;
    let changed = false;
    const content = m.content.map((b): Block => {
      if (b.type !== "tool_result") return b;
      const size = JSON.stringify(b.content ?? "").length;
      if (size < longer || (typeof b.content === "string" && b.content.startsWith(TAKEN_OUT))) return b;
      const call = callsById.get(b.tool_use_id);
      if (call) calls.push(call);
      const text = `${TAKEN_OUT} (${size.toLocaleString("en-US")} characters). Run ${call?.name ?? "the tool"} again if you need it.`;
      freed += estimateTokens(b.content) - estimateTokens(text);
      changed = true;
      return { ...b, content: text };
    });
    return changed ? { ...m, content } : m;
  });
  return { messages: result, freed: Math.max(0, freed), calls };
}

// What the harness adds around a request isn't part of what the user said.
const ADDED = /<(user-instructions|project-instructions|skills|memory|hook-output)\b[^>]*>[\s\S]*?<\/\1>\s*/g;

/** The conversation as Markdown. */
export function transcript(messages: Message[]): string {
  const parts = messages.map((m) => {
    if (typeof m.content === "string") return `## User\n\n${m.content.replace(ADDED, "")}`;
    const blocks = m.content.map((b) => {
      if (b.type === "text") return b.text;
      if (b.type === "image") return "*(image)*";
      if (b.type === "tool_use") return `**${b.name}**\n\n${fence(JSON.stringify(b.input, null, 2), "json")}`;
      if (b.type === "tool_result") return fence(typeof b.content === "string" ? b.content : "");
      return "";
    }).filter(Boolean).join("\n\n");
    const isResult = m.content.some((b) => b.type === "tool_result");
    return blocks && `${isResult ? "### Result" : m.role === "user" ? "## User" : "## Assistant"}\n\n${blocks}`;
  });
  return `${parts.filter(Boolean).join("\n\n")}\n`;
}

/** A code block whose fence is longer than any inside it. */
function fence(text: string, language = ""): string {
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map((m) => m[0].length));
  const marks = "`".repeat(longest + 1);
  return `${marks}${language}\n${text}\n${marks}`;
}
