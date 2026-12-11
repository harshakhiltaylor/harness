// One conversation in an editor, over the Agent Client Protocol. https://agentclientprotocol.com
import fs from "node:fs";
import path from "node:path";
import type { Answer, ToolCall, UI } from "../agent/types.ts";
import type { Message } from "../models/model.ts";
import { printable } from "../safety/text.ts";
import type { Frontend, Host, Typed } from "./frontend.ts";
import { Theme } from "./theme.ts";

/** What the editor offers us. */
export interface Editor {
  request(method: string, params: object, signal?: AbortSignal): Promise<unknown>;
  notify(method: string, params: object): void;
  /** It can show messages that aren't part of the answer. */
  notices: boolean;
}
export interface AcpFrontend extends Frontend {
  /** Passes on what the user sent, and waits until the agent is done with it. */
  prompt(line: Typed): Promise<"end_turn" | "cancelled">;
  cancel(): void;
  /** Shows a conversation that was opened again. */
  replay(turns: { text: string; messages: Message[] }[]): void;
}

const KINDS: Record<string, string> = {
  Read: "read", Edit: "edit", Write: "edit", NotebookEdit: "edit", Glob: "search", Grep: "search", CodeMap: "search", CodeSearch: "search", Recall: "search",
  Bash: "execute", Script: "execute", Job: "execute", WebFetch: "fetch", WebSearch: "fetch", Plan: "switch_mode", Agent: "think", Consult: "think",
};
const MAX_SHOWN = 100_000;
const text = (t: string) => ({ type: "content", content: { type: "text", text: printable(t).slice(0, MAX_SHOWN) } });
// Output is shown as it is, not as Markdown. The fence is longer than any inside.
const asIs = (t: string) => {
  const fence = "`".repeat(Math.max(3, ...[...t.matchAll(/`+/g)].map((m) => m[0].length + 1)));
  return `${fence}\n${t.trimEnd()}\n${fence}`;
};

export function acpFrontend(host: Host, root: string, sessionId: string, editor: Editor): AcpFrontend {
  const update = (sessionUpdate: string, data: object) => editor.notify("session/update", { sessionId, update: { sessionUpdate, ...data } });
  const say = (t: string) => update("agent_message_chunk", { content: { type: "text", text: printable(t) } });

  let waiting: ((line: Typed | null) => void) | null = null;
  let working: Parameters<Frontend["busy"]>[0] = null;
  let unfinished: ((how: "end_turn" | "cancelled") => void)[] = [];
  let cancelled = false;
  let ended = false;
  let questions = 0;
  let shown = { mode: host.status().mode, rest: "" };
  const queue: Typed[] = [];

  /** How the editor should show a call. */
  function describe(call: Pick<ToolCall, "name" | "preview" | "input" | "agent">): Record<string, unknown> {
    const input = (call.input ?? {}) as Record<string, unknown>;
    const first = call.preview.split("\n")[0]!.slice(0, 200);
    const file = typeof input.path === "string" ? path.resolve(root, input.path) : null;
    const said = (v: unknown): v is string => typeof v === "string" && v.length < MAX_SHOWN;
    const isNew = call.name === "Write" && file !== null && !fs.existsSync(file);
    const content = call.name === "Edit" && file && said(input.old_text) && said(input.new_text) ? [{ type: "diff", path: file, oldText: input.old_text, newText: input.new_text }]
      : isNew && said(input.content) ? [{ type: "diff", path: file, oldText: null, newText: input.content }]
      : call.preview.includes("\n") || call.preview.length > 200 ? [text(asIs(call.preview))] : [];
    return {
      title: printable(`${call.agent ? `${call.agent.label}: ` : ""}${call.name}${first ? ` ${first}` : ""}`), kind: KINDS[call.name] ?? "other", rawInput: input,
      ...(content.length ? { content } : {}), ...(file ? { locations: [{ path: file }] } : {}),
    };
  }

  /** The protocol has no questions of its own that every editor knows, but all can let the user approve something. */
  async function pickOne(question: string, detail: string, options: string[], signal?: AbortSignal): Promise<number | null> {
    const toolCallId = `question-${++questions}`;
    const call = { toolCallId, title: printable(question), kind: "other", ...(detail ? { content: [text(detail)] } : {}) };
    update("tool_call", { ...call, status: "pending" });
    const chosen = await approval(call, [
      ...options.map((name, i) => ({ optionId: String(i), name: printable(name), kind: "allow_once" })), { optionId: "none", name: "Cancel", kind: "reject_once" },
    ], signal);
    const at = /^\d+$/.test(chosen) && options[Number(chosen)] !== undefined ? Number(chosen) : null;
    update("tool_call_update", { toolCallId, status: at === null ? "failed" : "completed", content: [text(at === null ? "No answer" : options[at]!)] });
    return at;
  }

  /** The option the user chose, or "" if they didn't. */
  async function approval(toolCall: object, options: object[], signal?: AbortSignal): Promise<string> {
    if (ended || signal?.aborted) return "";
    const reply = await editor.request("session/request_permission", { sessionId, toolCall: { ...toolCall, status: "pending" }, options }, signal).catch(() => null);
    const outcome = (reply as { outcome?: { outcome?: unknown; optionId?: unknown } } | null)?.outcome;
    return outcome?.outcome === "selected" && typeof outcome.optionId === "string" ? outcome.optionId : "";
  }

  const ui: UI = {
    text: say,
    progress: (t) => update("agent_thought_chunk", { content: { type: "text", text: printable(t) } }),
    info: (message) => (editor.notices ? update("notice", { severity: "info", title: printable(message) }) : say(`\n\n*${printable(message).replace(/\*/g, "\\*")}*\n\n`)),
    todos: (items) => update("plan", { entries: items.map((t) => ({ content: t.text, priority: "medium", status: t.status === "done" ? "completed" : t.status })) }),
    toolStart(call) {
      if (call.name !== "Todo") update("tool_call", { toolCallId: call.id, status: "in_progress", ...describe(call) });
    },
    toolEnd(call, ok, output) {
      if (call.name === "Todo") return;
      const keepsDiff = ok && ["Edit", "Write"].includes(call.name);
      update("tool_call_update", { toolCallId: call.id, status: ok ? "completed" : "failed", ...(keepsDiff ? {} : { content: [text(asIs(output))] }) });
    },
    async choose({ question, detail, options }, signal) {
      const at = await pickOne(question, detail ?? "", options, signal);
      return at === null ? null : options[at]!;
    },
    async ask(q, signal): Promise<Answer> {
      const { content = [], ...call } = describe({ name: q.tool, preview: q.preview, input: undefined });
      const chosen = await approval({ toolCallId: q.call ?? `question-${++questions}`, ...call, content: [...(content as object[]), text(`Why you're asked: ${q.reason}`)] }, [
        { optionId: "yes", name: "Yes", kind: "allow_once" },
        ...(q.canAlways ? [{ optionId: "always", name: "Yes, for the rest of this session", kind: "allow_always" }] : []),
        { optionId: "no", name: "No", kind: "reject_once" },
      ], signal);
      // Anything that isn't clearly a yes is a no.
      return { answer: chosen === "yes" || (chosen === "always" && q.canAlways) ? chosen : "no", ...(signal.aborted ? { note: "interrupted" } : {}) };
    },
  };

  function refresh() {
    const s = host.status();
    if (ended) return;
    if (shown.mode !== s.mode) update("current_mode_update", { currentModeId: s.mode });
    const rest = JSON.stringify([s.contextTokens, s.contextLimit, s.costUsd]);
    if (s.contextTokens && rest !== shown.rest) update("usage_update", { used: s.contextTokens, size: s.contextLimit, ...(s.costUsd ? { cost: { amount: s.costUsd, currency: "USD" } } : {}) });
    shown = { mode: s.mode, rest };
  }

  const finish = () => {
    const done = unfinished;
    unfinished = [];
    for (const f of done) f(cancelled ? "cancelled" : "end_turn");
    cancelled = false;
  };

  return {
    theme: new Theme("plain"),
    ui,
    print: (t) => say(`\n${asIs(t)}\n`),
    result: (t) => say(`\n${asIs(t)}\n`),
    welcome() {},
    prompt(line) {
      return new Promise((resolve) => {
        if (ended) return resolve("cancelled");
        unfinished.push(resolve);
        if (working) working.typed(line);
        else if (waiting) waiting(line);
        else queue.push(line);
      });
    },
    cancel() {
      if (!unfinished.length && !working) return;
      cancelled = true;
      queue.length = 0;
      working?.interrupt();
    },
    read(signal) {
      if (ended) return Promise.resolve(null);
      const next = queue.shift();
      if (next !== undefined) return Promise.resolve(next);
      finish(); // everything that was asked has been dealt with
      if (signal.aborted) return Promise.resolve("");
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
    pick: (question, items) => pickOne(question, "", items),
    busy(work) {
      working = work;
      if (work && (ended || cancelled)) work.interrupt();
      if (!work) refresh();
    },
    refresh,
    toggleVim() {
      throw new Error("Vim keys need the full interface.");
    },
    close() {
      if (ended) return;
      ended = true;
      working?.interrupt();
      cancelled = true;
      finish();
      waiting?.(null);
    },
    replay(turns) {
      for (const turn of turns) {
        update("user_message_chunk", { content: { type: "text", text: printable(turn.text) } });
        for (const { role, content } of turn.messages) {
          if (typeof content === "string") {
            if (role === "assistant") say(content);
            continue; // what the user typed is there already, and the rest was for the model
          }
          for (const b of content) {
            if (b.type === "text" && role === "assistant") say(b.text);
            else if (b.type === "tool_use") update("tool_call", { toolCallId: b.id, title: b.name, kind: KINDS[b.name] ?? "other", status: "completed", rawInput: b.input });
            else if (b.type === "tool_result") update("tool_call_update", { toolCallId: b.tool_use_id, status: b.is_error ? "failed" : "completed", ...(typeof b.content === "string" ? { content: [text(asIs(b.content))] } : {}) });
          }
        }
      }
    },
  };
}
