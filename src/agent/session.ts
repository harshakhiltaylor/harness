// Saves conversations so they can be resumed or rewound, and keeps an audit log of every tool call.
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { projectSlug, STATE_DIR } from "../config/settings.ts";
import type { Block, Message } from "../models/model.ts";
import type { Change, Journal } from "../tools/files/workspace.ts";

type Entry =
  | { type: "start"; system: string; tracked?: boolean } // tracked: "outsiders" is recorded when it happens
  | { type: "prompt"; text: string } // what the user typed
  | { type: "add"; messages: Message[] }
  | { type: "replace"; messages: Message[] } // after compaction or a rollback
  | { type: "change"; turn: number; file: string; before: string | null; after: string | null; content?: string | null | undefined; by?: string | undefined; mode?: number | undefined } // before and content are base64
  | { type: "forget"; turn: number; keep?: boolean } // file changes from this turn on were undone; keep: they still belong to their branch
  | { type: "rewind"; turn: number }
  | { type: "go"; turn: number; files: boolean } // to the end of another request, usually on another branch
  | { type: "name"; name: string }
  | { type: "outsiders" } // something from the web or an outside tool is in the conversation now
  | { type: "doing"; content: Block[] } // the model's reply, saved before its tools run
  | { type: "did"; id: string; ok: boolean; output: string } // one of those is done, while others still run
  | { type: "end" }; // work on the request stopped in the normal way

/** A request the conversation can go back to. Requests form a tree: going back and asking something else starts a branch. */
export interface Point {
  turn: number;
  text: string;
  parent: number | null;
  before: Message[];
  /** The conversation as it was when it last moved on from here. */
  after: Message[];
  edits: Change[];
}

/** One request and what came of it, for searching. */
export interface Told {
  request: string;
  answer: string;
}

export class Session implements Journal {
  readonly file: string;
  readonly auditFile: string;
  system: string;
  messages: Message[] = [];
  /** The requests that led here, oldest first. */
  points: Point[] = [];
  /** Every request, on all branches. */
  readonly all = new Map<number, Point>();
  /** The edits that are in the project's files now. */
  changes: Change[] = [];
  readonly originals = new Map<string, Buffer | null>();
  name = "";
  /** Something from the web or an outside tool is in this conversation. */
  outsiders = false;
  /** The harness stopped in the middle of the last request. */
  cutOff = false;

  /** Counts requests, and never goes back, so each one keeps its own number. */
  private count = 0;
  private doing: { content: Block[]; done: Map<string, { ok: boolean; output: string }> } | null = null;

  private saved = false;
  private role = "main";

  private constructor(file: string, system: string) {
    this.file = file;
    this.auditFile = file.replace(/\.jsonl$/, ".audit.jsonl");
    this.system = system;
  }

  static create(root: string, system: string, stateDir = STATE_DIR): Session {
    const name = `${new Date().toISOString().replace(/[:.]/g, "-")}-${randomUUID().slice(0, 8)}.jsonl`;
    return new Session(path.join(folder(root, stateDir), name), system);
  }

  /** Same audit log, but the subagent's own conversation isn't kept. */
  forSubagent(system: string): Session {
    const session = new Session(this.file, system);
    session.role = "subagent";
    return session;
  }

  /** A new conversation that starts out the same as this one. */
  copy(): Session {
    const name = `${new Date().toISOString().replace(/[:.]/g, "-")}-${randomUUID().slice(0, 8)}.jsonl`;
    const session = new Session(path.join(path.dirname(this.file), name), this.system);
    if (this.saved) {
      fs.copyFileSync(this.file, session.file);
      fs.chmodSync(session.file, 0o600);
      return Session.open(session.file);
    }
    return session;
  }

  /** What other programs call this conversation. */
  get id(): string {
    return path.basename(this.file, ".jsonl");
  }

  /** The conversation in this folder with that id. */
  static find(root: string, id: string, stateDir = STATE_DIR): Session | null {
    const file = path.join(folder(root, stateDir), `${id}.jsonl`);
    return /^[\w-]+$/.test(id) && fs.existsSync(file) ? Session.open(file) : null;
  }

  /** Earlier conversations in this folder, newest first. */
  static list(root: string, stateDir = STATE_DIR): { id: string; file: string; title: string; when: Date }[] {
    const dir = folder(root, stateDir);
    if (!fs.existsSync(dir)) return [];
    const names = fs.readdirSync(dir).filter((f) => f.endsWith(".jsonl") && !f.endsWith(".audit.jsonl"));
    return names.sort().reverse().map((name) => {
      const file = path.join(dir, name);
      const entries = readEntries(file);
      const unsaid = takenBack(entries);
      const prompts = entries.filter((e) => e.type === "prompt");
      const first = prompts.find((p) => !unsaid.has(p)) ?? prompts[0];
      const given = entries.findLast((e) => e.type === "name");
      return { id: name.slice(0, -6), file, title: given?.name || first?.text || "(untitled)", when: fs.statSync(file).mtime };
    });
  }

  /** What was asked and answered in a conversation, on all its branches. */
  static told(file: string): { told: Told[]; outsiders: boolean } {
    const told: Told[] = [];
    let outsiders = false;
    const entries = readEntries(file);
    const unsaid = takenBack(entries);
    for (const e of entries) {
      if (unsaid.has(e)) continue;
      if (e.type === "start") outsiders = !e.tracked;
      else if (e.type === "outsiders") outsiders = true;
      else if (e.type === "prompt") told.push({ request: e.text, answer: "" });
      else if (e.type === "add" && told.length) {
        const text = e.messages.filter((m) => m.role === "assistant").map((m) => (typeof m.content === "string" ? m.content : m.content.map((b) => (b.type === "text" ? b.text : "")).join(""))).join("\n").trim();
        if (text) told.at(-1)!.answer += `${text}\n`;
      }
    }
    return { told, outsiders };
  }

  static latest(root: string, stateDir = STATE_DIR): Session | null {
    const newest = Session.list(root, stateDir)[0];
    return newest ? Session.open(newest.file) : null;
  }

  /** Reopens a conversation with the system prompt it started with. */
  static open(file: string): Session {
    const text = fs.readFileSync(file);
    const end = text.lastIndexOf("\n") + 1;
    if (end < text.length) fs.truncateSync(file, end); // a half-written last line would damage the next one
    const session = new Session(file, "");
    for (const entry of readEntries(file)) session.apply(entry);
    session.saved = true;
    session.recover();
    return session;
  }

  /** If the harness stopped while tools ran, the model's call is kept, with what is known about its results. */
  private recover() {
    if (this.doing) {
      const { content, done } = this.doing;
      const results = content.flatMap((b): Block[] => {
        if (b.type !== "tool_use") return [];
        const { ok, output } = done.get(b.id) ?? {
          ok: false, output: "The harness stopped while this was running, so the result is unknown. It may have done some or all of its work, or still be running. Check before you do it again.",
        };
        return [{ type: "tool_result", tool_use_id: b.id, content: output, is_error: !ok }];
      });
      this.append({ type: "add", messages: [{ role: "assistant", content }, { role: "user", content: results }] });
    }
    // Conversations from before this was recorded have no "end", so look at who spoke last as well.
    this.cutOff &&= this.messages.at(-1)?.role === "user";
  }

  /** The request the conversation is at, or null before the first. */
  get here(): Point | null {
    return this.points.at(-1) ?? null;
  }

  get turn(): number {
    return this.here?.turn ?? this.count;
  }

  /** A request and those that led to it, oldest first. */
  private route(turn: number): Point[] {
    const point = this.all.get(turn);
    return point ? [...(point.parent === null ? [] : this.route(point.parent)), point] : [];
  }

  editsUpTo = (turn: number): Change[] => this.route(turn).flatMap((p) => p.edits);

  append(entry: Entry) {
    this.apply(entry);
    if (this.role === "subagent" || ((entry.type === "end" || entry.type === "outsiders") && !this.saved)) return;
    if (!this.saved) {
      this.saved = true; // the file appears with the first request, so opening and quitting leaves nothing behind
      fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
      this.write({ type: "start", system: this.system, tracked: true });
      if (this.outsiders && entry.type !== "outsiders") this.write({ type: "outsiders" });
    }
    this.write(entry);
  }

  record(c: Change) {
    this.append({ type: "change", ...c, before: c.before && c.before.toString("base64"), content: c.content && c.content.toString("base64") });
  }

  forget(turn: number, keep: boolean) {
    this.append({ type: "forget", turn, keep });
  }

  audit(entry: Record<string, unknown>) {
    const line = JSON.stringify({ time: new Date().toISOString(), agent: this.role, ...entry });
    fs.mkdirSync(path.dirname(this.auditFile), { recursive: true, mode: 0o700 }); // an extension can act before the first request
    fs.appendFileSync(this.auditFile, line + "\n", { mode: 0o600 });
  }

  private write(entry: Entry) {
    fs.appendFileSync(this.file, JSON.stringify(entry) + "\n", { mode: 0o600 });
  }

  /** Both a live conversation and a reopened one are built by applying the same entries. */
  private apply(e: Entry) {
    if (["prompt", "rewind", "go"].includes(e.type) && this.here) this.here.after = this.messages;
    if (["prompt", "rewind", "go", "add", "replace"].includes(e.type)) this.doing = null;
    if (e.type === "start") {
      this.system = e.system;
      this.outsiders = !e.tracked; // nobody kept track in older ones
    } else if (e.type === "outsiders") this.outsiders = true;
    else if (e.type === "name") this.name = e.name;
    else if (e.type === "end") this.cutOff = false;
    else if (e.type === "doing") this.doing = { content: e.content, done: new Map() };
    else if (e.type === "did") this.doing?.done.set(e.id, e);
    else if (e.type === "prompt") {
      const point: Point = { turn: ++this.count, text: e.text, parent: this.here?.turn ?? null, before: this.messages, after: this.messages, edits: [] };
      this.all.set(point.turn, point);
      this.points = [...this.points, point];
      this.cutOff = true;
    } else if (e.type === "add") this.messages = [...this.messages, ...e.messages];
    else if (e.type === "replace") this.messages = e.messages;
    else if (e.type === "change") {
      const before = e.before === null ? null : Buffer.from(e.before, "base64");
      const content = typeof e.content === "string" ? Buffer.from(e.content, "base64") : e.content;
      const change: Change = { turn: e.turn, file: e.file, before, after: e.after, content, by: e.by, mode: e.mode };
      if (!this.originals.has(e.file)) this.originals.set(e.file, before);
      this.changes.push(change);
      (this.points.find((p) => p.turn === e.turn) ?? this.here)?.edits.push(change); // redone changes belong to an earlier one
    } else if (e.type === "forget") {
      this.changes = this.changes.filter((c) => c.turn < e.turn);
      if (!e.keep) for (const p of this.points) if (p.turn >= e.turn) p.edits = [];
    } else if (e.type === "go") {
      this.points = this.route(e.turn);
      this.messages = this.here!.after;
      if (e.files) this.changes = this.editsUpTo(e.turn);
    } else if (e.type === "rewind") {
      this.messages = this.points.find((p) => p.turn === e.turn)?.before ?? this.messages;
      this.points = this.points.filter((p) => p.turn < e.turn);
    }
  }
}

/** Requests that the user took back before there was an answer, such as one with a typing mistake. */
function takenBack(entries: Entry[]): Set<Entry> {
  const found = new Set<Entry>();
  let last: Entry | null = null;
  for (const e of entries) {
    if (e.type === "prompt") last = e;
    else if (e.type === "rewind" && last) found.add(last);
    if (e.type === "rewind" || e.type === "doing" || (e.type === "add" && e.messages.some((m) => m.role === "assistant"))) last = null;
  }
  return found;
}

/** Skips a last line that was cut off, as when the computer lost power while saving. */
function readEntries(file: string): Entry[] {
  const lines = fs.readFileSync(file, "utf8").split("\n").filter(Boolean);
  return lines.flatMap((line, i) => {
    try {
      return [JSON.parse(line) as Entry];
    } catch (err) {
      if (i === lines.length - 1) return [];
      throw new Error(`${file} is damaged at line ${i + 1}: ${(err as Error).message}`);
    }
  });
}

const folder = (root: string, stateDir: string) => path.join(stateDir, "sessions", projectSlug(root));
