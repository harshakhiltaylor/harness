// Local models make mistakes hosted ones rarely do: they write tool calls as plain text, quote numbers,
// or fill in options they were meant to leave out. This file reads what they meant.
// Nothing here skips a check: the result goes through the same validation and approval as any other call.

export interface FoundCall {
  name: string;
  input: unknown;
}

/** Tool name as the harness knows it, allowing for different capitals or a "functions." prefix. */
export function matchName(name: string, known: string[]): string | undefined {
  const plain = name.trim().replace(/^(functions?|tools?)[.:]/i, "");
  return known.find((k) => k === plain) ?? known.find((k) => k.toLowerCase() === plain.toLowerCase());
}

/** Parses JSON, also accepting raw line breaks inside strings and trailing commas. Undefined if it can't. */
export function looseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {}
  let out = "";
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (inString) {
      if (c === "\\") {
        out += c + (text[++i] ?? "");
        continue;
      }
      if (c === '"') inString = false;
      out += c === "\n" ? "\\n" : c === "\r" ? "\\r" : c === "\t" ? "\\t" : c;
    } else {
      if (c === '"') inString = true;
      if (c === "," && /^\s*[}\]]/.test(text.slice(i + 1))) continue;
      out += c;
    }
  }
  try {
    return JSON.parse(out);
  } catch {
    return undefined;
  }
}

/** The end of the JSON object or list starting at `start`, or -1 if it never closes. */
function jsonEnd(text: string, start: number): number {
  let depth = 0;
  let inString = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (c === "\\") i++;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === "{" || c === "[") depth++;
    else if ((c === "}" || c === "]") && --depth === 0) return i + 1;
  }
  return -1;
}

function fromJson(value: unknown): FoundCall[] {
  if (Array.isArray(value)) return value.flatMap(fromJson);
  if (!value || typeof value !== "object") return [];
  const v = value as Record<string, unknown>;
  if (v.function && typeof v.function === "object") return fromJson(v.function);
  const input = v.arguments ?? v.parameters ?? v.input;
  if (typeof v.name !== "string" || input === undefined) return [];
  return [{ name: v.name, input: typeof input === "string" ? (looseJson(input) ?? input) : input }];
}

/** <function=Read><parameter=path>a.ts</parameter></function>, as Qwen coder models write it. */
function fromTags(text: string): FoundCall[] {
  return [...text.matchAll(/<function=([\w.:-]+)>([\s\S]*?)<\/function>/g)].map(([, name, body]) => {
    const input: Record<string, string> = {};
    for (const [, key, value] of body!.matchAll(/<parameter=([\w-]+)>([\s\S]*?)<\/parameter>/g)) {
      input[key!] = value!.replace(/^\n/, "").replace(/\n$/, "");
    }
    return { name: name!, input };
  });
}

/** Finds tool calls written as text. Returns them with the text around them. */
export function extractCalls(text: string, known: string[]): { text: string; calls: FoundCall[] } {
  const calls: FoundCall[] = [];
  let rest = text;
  const take = (from: number, to: number, found: FoundCall[]) => {
    if (!found.length) return false;
    calls.push(...found);
    rest = rest.slice(0, from) + rest.slice(to);
    return true;
  };

  // <tool_call>...</tool_call>, with JSON or <function=...> inside. The closing tag is sometimes missing.
  for (let at = rest.indexOf("<tool_call>"); at >= 0; at = rest.indexOf("<tool_call>", at)) {
    const close = rest.indexOf("</tool_call>", at);
    const inner = rest.slice(at + 11, close < 0 ? undefined : close);
    const found = inner.includes("<function=") ? fromTags(inner) : fromJson(looseJson(inner.trim()));
    if (!take(at, close < 0 ? rest.length : close + 12, found)) at += 11;
  }
  const tagged = fromTags(rest);
  if (tagged.length) {
    calls.push(...tagged);
    rest = rest.replace(/<function=[\w.:-]+>[\s\S]*?<\/function>/g, "").replaceAll("</tool_call>", "");
  }
  // Mistral: [TOOL_CALLS][{...}] or [TOOL_CALLS]name[ARGS]{...}
  for (let at = rest.indexOf("[TOOL_CALLS]"); at >= 0; at = rest.indexOf("[TOOL_CALLS]", at)) {
    const named = /^\s*([\w.-]+)\s*\[ARGS\]\s*/.exec(rest.slice(at + 12));
    const start = named ? at + 12 + named[0].length : at + 12 + rest.slice(at + 12).search(/\S|$/);
    const end = jsonEnd(rest, start);
    const value = end < 0 ? undefined : looseJson(rest.slice(start, end));
    const found = named && value !== undefined ? [{ name: named[1]!, input: value }] : fromJson(value);
    if (!take(at, end, found)) at += 12;
  }
  // A reply that is nothing but a JSON call. Without tags it could be an example, so the tool must exist.
  if (!calls.length) {
    const bare = rest.trim().replace(/^<\|python_tag\|>/, "").replace(/^```\w*\n([\s\S]*)\n```$/, "$1").trim();
    if (/^[{[]/.test(bare)) {
      const found = fromJson(looseJson(bare));
      if (found.length && found.every((c) => matchName(c.name, known))) return { text: "", calls: found };
    }
  }
  return { text: rest.trim(), calls };
}

const CALL_MARKS = ["<tool_call>", "<function=", "[TOOL_CALLS]", "<|python_tag|>"];

/**
 * Sorts streamed text into what to show, reasoning inside <think> tags, and tool calls,
 * which are held back so the user doesn't see raw markup.
 */
export class TextSorter {
  /** The reply so far, without reasoning. */
  text = "";
  thinking = "";
  private waiting = "";
  private state: "text" | "think" | "call" = "text";
  private held = "";
  private onText: (s: string) => void;
  private onThinking: (s: string) => void;

  constructor(onText: (s: string) => void, onThinking: (s: string) => void) {
    this.onText = onText;
    this.onThinking = onThinking;
  }

  add(delta: string) {
    this.waiting += delta;
    for (;;) {
      if (this.state === "think") {
        const end = this.waiting.indexOf("</think>");
        this.think(end < 0 ? this.ready(["</think>"]) : this.waiting.slice(0, end));
        if (end < 0) return;
        this.waiting = this.waiting.slice(end).replace(/^<\/think>\s*/, "");
        this.state = "text";
        continue;
      }
      if (this.state === "call") {
        this.text += this.waiting;
        this.held += this.waiting;
        this.waiting = "";
        return;
      }
      // A reply that starts like JSON may turn out to be a tool call.
      if (!this.text.trim() && /^\s*(\{|\[|`{1,3}(json|tool)?)/.test(this.waiting)) {
        if (/^\s*`{0,2}$/.test(this.waiting)) return;
        if (/^\s*(\{|\[(?!TOOL)|```(json|tool)?\s*[{[])/.test(this.waiting)) {
          this.state = "call";
          continue;
        }
        if (/^\s*```\w*\s*$/.test(this.waiting)) return;
      }
      const marks = ["<think>", ...CALL_MARKS].map((m) => ({ m, at: this.waiting.indexOf(m) })).filter((x) => x.at >= 0);
      const next = marks.sort((a, b) => a.at - b.at)[0];
      this.show(next ? this.waiting.slice(0, next.at) : this.ready(["<think>", ...CALL_MARKS]));
      if (!next) return;
      this.waiting = this.waiting.slice(next.at);
      if (next.m === "<think>") this.waiting = this.waiting.slice(7);
      this.state = next.m === "<think>" ? "think" : "call";
    }
  }

  /** Everything but an ending that could be the start of a mark. The rest stays for the next delta. */
  private ready(marks: string[]): string {
    let keep = 0;
    for (const mark of marks) {
      for (let n = Math.min(mark.length - 1, this.waiting.length); n > keep; n--) {
        if (this.waiting.endsWith(mark.slice(0, n))) keep = n;
      }
    }
    const out = this.waiting.slice(0, this.waiting.length - keep);
    this.waiting = this.waiting.slice(out.length);
    return out;
  }

  private show(s: string) {
    if (!s) return;
    this.text += s;
    this.onText(s);
  }

  private think(s: string) {
    if (!s) return;
    this.thinking += s;
    this.onThinking(s);
  }

  /** Call once the reply is complete. */
  end(known: string[]): { text: string; calls: FoundCall[] } {
    if (this.state === "think") this.think(this.waiting);
    else if (this.state === "text") this.show(this.waiting);
    this.waiting = "";
    // Some models' templates open the reasoning themselves, so only the closing tag arrives.
    const close = this.text.indexOf("</think>");
    if (close >= 0) {
      this.thinking += this.text.slice(0, close);
      this.text = this.text.slice(close + 8).trim();
    }
    const found = known.length ? extractCalls(this.text, known) : { text: this.text.trim(), calls: [] };
    if (!found.calls.length && this.held) this.onText(this.held); // it wasn't a call after all
    return found;
  }
}

type Schema = {
  type?: string; enum?: unknown[]; properties?: Record<string, Schema>; required?: string[]; items?: Schema;
  minimum?: number; maximum?: number;
};

/** Fixes inputs that fail validation for reasons of form, not meaning. */
export function repairInput(schema: Schema, value: unknown): unknown {
  if (typeof value === "string" && schema.type && schema.type !== "string") {
    if (schema.type === "boolean" && /^(true|false)$/i.test(value)) return value.toLowerCase() === "true";
    if (/^(integer|number)$/.test(schema.type) && value.trim() && Number.isFinite(Number(value))) return Number(value);
    if (schema.type === "object" || schema.type === "array") {
      const parsed = looseJson(value);
      if (parsed && typeof parsed === "object") return repairInput(schema, parsed);
    }
    return value;
  }
  if (schema.type === "string" && typeof value === "number") return String(value);
  if (schema.type === "array" && Array.isArray(value)) return value.map((v) => repairInput(schema.items ?? {}, v));
  if (schema.type !== "object" || !value || typeof value !== "object" || Array.isArray(value)) return value;

  const out: Record<string, unknown> = {};
  for (const [key, raw] of Object.entries(value)) {
    const s = schema.properties?.[key];
    let v = s ? repairInput(s, raw) : raw;
    if (s && !schema.required?.includes(key)) {
      // Options filled in with a stand-in for "not set".
      if (v === null || (s.enum && !s.enum.includes(v) && ["", "none", "null", false].includes(v as string))) continue;
      if (typeof v === "number" && s.minimum !== undefined && v < s.minimum) continue;
      if (typeof v === "number" && s.maximum !== undefined && v > s.maximum) v = s.maximum;
    }
    out[key] = v;
  }
  return out;
}
