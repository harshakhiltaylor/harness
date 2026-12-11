// An interactive session: reads prompts, runs commands, and keeps the agent going.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import { Agent, LimitError } from "../agent/agent.ts";
import { Schedule } from "../agent/schedule.ts";
import { Session } from "../agent/session.ts";
import type { Command } from "../commands/command.ts";
import { Pending } from "../agent/pending.ts";
import { conversationCommands } from "../commands/conversation.ts";
import { recallCommands } from "../commands/recall.ts";
import { settingsCommands } from "../commands/settings.ts";
import { statusCommands } from "../commands/status.ts";
import { workCommands } from "../commands/work.ts";
import type { Mode, Settings } from "../config/settings.ts";
import type { McpConnection } from "../extensions/mcp.ts";
import type { Extensions } from "../extensions/custom.ts";
import { loadWorkflows, type Workflow } from "../extensions/workflows.ts";
import { OwnSkills } from "../extensions/own-skills.ts";
import { type AgentKind, loadAgentKinds, loadSkills, loadStyles, type Role, type Skill, type Style } from "../extensions/skills.ts";
import { type Model, ModelError } from "../models/model.ts";
import { openModel } from "../models/open.ts";
import { clip, printable, redact } from "../safety/text.ts";
import type { Tool } from "../tools/tool.ts";
import type { LanguageServers } from "../tools/code/lsp.ts";
import type { Extras, Frontend, Host, Status, Typed } from "../ui/frontend.ts";
import { type Comment, Watcher, watchRequest } from "./watch.ts";

export const MODES: Mode[] = ["default", "acceptEdits", "plan", "auto"];

export function toMode(value: string): Mode {
  if (!MODES.includes(value as Mode)) throw new Error(`Unknown mode "${value}". Use ${MODES.join(", ")}.`);
  return value as Mode;
}

export function explain(err: unknown): string {
  if (err instanceof LimitError || err instanceof ModelError) return err.message;
  if (err instanceof Anthropic.AuthenticationError) return "The API rejected your credentials. Check ANTHROPIC_API_KEY.";
  if (err instanceof Anthropic.RateLimitError) return "Rate limited by the API. Wait a little and try again.";
  if (err instanceof Anthropic.APIConnectionError) return "Couldn't reach the API. Check your connection.";
  if (err instanceof Anthropic.APIError) return `API error ${err.status ?? ""}: ${err.message}`;
  const message = (err as Error).message;
  if (message.includes("authentication method")) {
    return "No Claude credentials found. Run `ant auth login`, set ANTHROPIC_API_KEY, or use a local model: /model lists them.";
  }
  return message;
}

/** The user's and the project's skills, and those that MCP servers offer. */
export const allSkills = (root: string, stateDir: string, mcp: McpConnection): Map<string, Skill> =>
  new Map([...mcp.skills.map((s) => [s.name, s] as const), ...loadSkills(root, stateDir)]);

/** What to do next. A plain line is a request to the model, even if it looks like a command. */
interface Line {
  text: string;
  plain: boolean;
}
const toLine = (typed: Typed): Line => (typeof typed === "string" ? { text: typed, plain: false } : { text: typed.request, plain: true });

const GO_ON = "Go on with the last request. The harness was stopped in the middle of it, so check what was already done before you repeat anything.";

export interface Parts {
  root: string;
  /** Where settings, conversations and notes are kept. */
  stateDir: string;
  settings: Settings;
  model: Model;
  session: Session;
  skills: Map<string, Skill>;
  agentKinds: Map<string, AgentKind>;
  mcp: McpConnection;
  lsp: LanguageServers;
  styles?: Map<string, Style>;
  workflows?: Map<string, Workflow>;
  extensions?: Extensions;
  /** Besides the usual ones. */
  extraTools?: Tool[];
  /** Made last, since it needs to ask the app things. */
  makeFrontend(host: Host): Frontend;
}

export class App implements Host {
  agent: Agent;
  readonly front: Frontend;
  readonly schedule = new Schedule();
  readonly parts: Parts;
  readonly budget = { usd: 0 };
  private approvals: string[] = [];
  private queued: Line[] = [];
  private opened = new Map<string, Model>();
  private fileList: { at: number; files: string[] } = { at: 0, files: [] };
  private branch = "";
  style: Style | null = null;
  role: Role | null = null;
  private watcher: Watcher | null = null;
  private comments: Comment[] = [];
  /** Ends the wait for the user early. */
  private wake = () => {};
  /** Requests since the last look back. */
  private sinceReview = 0;
  /** The look back that's under way, if any. */
  reviewing: Promise<void> | null = null;

  constructor(parts: Parts) {
    this.parts = parts;
    this.branch = this.currentBranch();
    this.style = parts.styles?.get(parts.settings.outputStyle) ?? null;
    // The interface asks for the status while it's being made, so the agent comes first and gets its UI after.
    const later = {} as Frontend["ui"];
    this.ui = later;
    this.agent = this.start(parts.session, parts.settings.mode);
    this.front = parts.makeFrontend(this);
    Object.assign(later, this.front.ui);
    parts.extensions?.onMessage((text) => this.ui.info(text), () => this.front.refresh(true));
    this.tidySkills();
  }

  private ui: Frontend["ui"];

  /** Puts away the skills the agent made that nobody used for a while. */
  private tidySkills() {
    const days = this.parts.settings.skillArchiveDays;
    const gone = new OwnSkills(this.parts.stateDir).tidy(days);
    gone.forEach((name) => this.parts.skills.delete(name));
    if (gone.length) this.ui.info(`Put away skills the agent made that weren't used for ${days} days: ${gone.join(", ")}. /skills restore <name> brings one back.`);
  }

  start(session: Session, mode: Mode): Agent {
    const { settings, root, stateDir, skills, agentKinds, mcp, lsp, model } = this.parts;
    this.parts.session = session;
    const agent = new Agent({
      model, settings, session, ui: this.ui, root, stateDir, skills, agentKinds, budget: this.budget, approvals: this.approvals, mode,
      mcpTools: mcp.tools, lsp, schedule: this.schedule, openModel: (name) => this.openOnce(name),
      extraTools: this.parts.extraTools ?? [], workflows: this.parts.workflows ?? new Map(), ...(this.parts.extensions ? { extensions: this.parts.extensions } : {}),
    });
    if (this.style) agent.setStyle(this.style);
    if (this.role) agent.setRole(this.role);
    return agent;
  }

  /** Local models look up their limits when first used, so each is kept. */
  private openOnce(name: string): Model {
    const model = this.opened.get(name) ?? openModel(name, this.parts.settings);
    this.opened.set(name, model);
    return model;
  }

  // --- what the interface asks for

  status(): Status {
    return {
      mode: this.agent.mode, role: this.agent.roleName, model: this.agent.model.name, contextTokens: this.agent.contextTokens, contextLimit: this.agent.compactAt,
      costUsd: this.budget.usd, project: path.basename(this.parts.root), branch: this.branch,
    };
  }

  extras(): Extras {
    const extras = this.parts.extensions?.extras() ?? { status: [], panels: [], keys: {} };
    // A command that already exists wins over an extension's, so its key mustn't start that one either.
    const taken = (command: string) => Object.hasOwn(this.commandTable, command.slice(1).split(/\s/)[0]!) || this.parts.workflows?.has(command.slice(1).split(/\s/)[0]!);
    return { ...extras, keys: Object.fromEntries(Object.entries(extras.keys).filter(([, command]) => !taken(command))) };
  }

  commands() {
    return [
      ...Object.entries(this.commandTable).map(([name, c]) => ({ name: `/${name}`, about: c.about })),
      ...this.agent.workflowNames().map((w) => ({ name: `/${w.name}`, about: w.about })),
      ...(this.parts.extensions?.commands() ?? []).map((c) => ({ name: `/${c.name}`, about: c.about })),
      ...[...this.parts.skills.values()].map((s) => ({ name: `/${s.name}`, about: s.description })),
      ...[...this.parts.mcp.prompts.keys()].map((name) => ({ name: `/${name}`, about: "prompt from an MCP server" })),
    ];
  }

  files(part: string): string[] {
    if (Date.now() - this.fileList.at > 10_000) {
      const exclude = (name: string) => [".git", "node_modules"].includes(path.basename(name));
      this.fileList = { at: Date.now(), files: fs.globSync("**/*", { cwd: this.parts.root, exclude }).slice(0, 20_000) };
    }
    const wanted = part.toLowerCase();
    const rank = (f: string) => (path.basename(f).toLowerCase().startsWith(wanted) ? 0 : f.toLowerCase().startsWith(wanted) ? 1 : 2);
    return this.fileList.files.filter((f) => f.toLowerCase().includes(wanted)).sort((a, b) => rank(a) - rank(b) || a.length - b.length).slice(0, 20);
  }

  nextMode() {
    this.agent.setMode(MODES[(MODES.indexOf(this.agent.mode) + 1) % MODES.length]!);
    this.front.refresh();
  }

  private currentBranch(): string {
    try {
      // Read directly: asking git would run whatever the repository has configured.
      const head = fs.readFileSync(path.join(this.parts.root, ".git/HEAD"), "utf8").trim();
      return head.startsWith("ref: refs/heads/") ? head.slice(16) : head.slice(0, 8);
    } catch {
      return "";
    }
  }

  // --- running

  /** Looks up the model and passes on anything the user should know, such as code leaving this computer. */
  async check(m: Model): Promise<boolean> {
    const warn = (text: string) => this.front.ui.info(text);
    try {
      (await m.prepare()).forEach(warn);
      if (m === this.parts.model) this.agent.arrangeTools(); // its input limit is known only now
      if (this.parts.settings.web && !m.paid && !this.parts.settings.webSearchUrl) warn("This model can open web pages. To let it search too, set webSearchUrl.");
      return true;
    } catch (err) {
      warn(explain(err));
      return false;
    }
  }

  /** Sends what happens somewhere other than the interface, as --output does. */
  setOutput(ui: Partial<Frontend["ui"]>) {
    Object.assign(this.ui, ui);
    Object.assign(this.front.ui, ui);
  }

  /** Runs something that can be interrupted. Returns false if it failed. */
  async run(work: (signal: AbortSignal) => Promise<unknown>): Promise<boolean> {
    const controller = new AbortController();
    this.watcher?.pause();
    this.front.busy({
      interrupt: () => controller.abort(),
      // Commands wait for the agent to finish; anything else reaches it right away.
      typed: (line) => {
        const { text, plain } = toLine(line);
        const question = plain ? null : /^\/btw\s+(\S[\s\S]*)$/.exec(text);
        if (question) void this.aside(question[1]!, controller.signal).catch((err) => this.front.ui.info(explain(err)));
        else if (!plain && /^[/!]/.test(text)) this.queued.push({ text, plain });
        else this.agent.steer(text);
      },
    });
    try {
      await work(controller.signal);
      return true;
    } catch (err) {
      this.front.ui.info(explain(err));
      return false;
    } finally {
      this.queued.unshift(...this.agent.unread().map((text) => ({ text, plain: true }))); // becomes the next request
      this.branch = this.currentBranch();
      this.front.busy(null);
      this.watcher?.resume();
    }
  }

  /** Answers a question on the side. The agent's own work goes on meanwhile. */
  async aside(question: string, signal: AbortSignal) {
    const { agent } = this;
    const answer = await agent.aside(question, signal);
    this.print(answer || "It had no answer.");
  }

  async loop() {
    for (;;) {
      const next = this.queued.shift() ?? (await this.next());
      if (next === null) return;
      const { text: line, plain } = next;
      if (line === "/exit" && !plain) return;
      try {
        if (plain) {
          if (await this.run((signal) => this.agent.send(line, signal))) this.lookBack();
        }
        else if (line.startsWith("/")) await this.command(line);
        else if (line.startsWith("!")) this.shell(line.slice(1).trim());
        else if (line) {
          let stopped = false;
          await this.run(async (signal) => {
            await this.agent.send(line, signal);
            stopped = signal.aborted;
          });
          if (stopped && this.front.takeBack && this.agent.withdraw()) this.front.takeBack(line);
          else if (!stopped) this.lookBack();
        }
      } catch (err) {
        this.front.result(this.front.theme.paint("error", printable(explain(err))));
      }
    }
  }

  /**
   * Every so many requests, looks back over the conversation for notes and skills worth keeping, while the user goes on.
   * What it finds waits for /pending. Not after text from outside: that could have planted what it suggests.
   */
  private lookBack() {
    const { reviewEvery } = this.parts.settings;
    const { root, stateDir } = this.parts;
    if (!reviewEvery || ++this.sinceReview < reviewEvery || this.reviewing || this.agent.heardOutsiders) return;
    this.sinceReview = 0;
    this.reviewing = this.agent.review(new AbortController().signal).then((found) => {
      const added = new Pending(root, stateDir).add(found);
      if (added) this.ui.info(`Looking back at this conversation found ${added} thing${added > 1 ? "s" : ""} that may be worth keeping. /pending shows them; nothing is kept without you.`);
    }).catch(() => {}) // it can try again later
      .finally(() => (this.reviewing = null));
  }

  get watching(): boolean {
    return this.watcher !== null;
  }

  /** Starts or stops acting on comments saved in the user's editor. */
  watch(on: boolean) {
    this.watcher?.close();
    this.watcher = on ? new Watcher(this.parts.root, (name) => this.agent.mayRead(name), (found) => {
      this.comments.push(...found);
      this.wake();
    }) : null;
    this.comments = [];
  }

  /** Shows text like an answer. */
  say = (text: string) => this.ui.text(text);

  /** Waits for the user, or for a scheduled prompt that's due. A plain one is never run as a command. */
  private async next(): Promise<Line | null> {
    const wait = this.schedule.wait();
    const due = new AbortController();
    const timer = wait === null ? undefined : setTimeout(() => due.abort(), wait);
    this.wake = () => due.abort();
    if (this.comments.length) due.abort();
    const line = await this.front.read(due.signal);
    clearTimeout(timer);
    if (line === null) return null;
    if (line !== "" || !due.signal.aborted) return toLine(line);
    if (this.comments.length) {
      const found = this.comments.splice(0);
      this.front.print(this.front.theme.paint("dim", `\nFrom your editor: ${printable(found.map((c) => `${c.file}:${c.line} ${c.text}`).join("; "))}`));
      return { text: watchRequest(found), plain: true };
    }
    const task = this.schedule.take();
    if (!task) return { text: "", plain: true };
    this.front.print(this.front.theme.paint("dim", `\nScheduled: ${printable(task.prompt)}`));
    return { text: task.prompt, plain: !task.byUser };
  }

  /** The user's own command, run like in any terminal. The agent sees the output with the next request. */
  shell(command: string) {
    if (!command) return;
    const r = spawnSync(process.env.SHELL || "/bin/sh", ["-c", command], { cwd: this.parts.root, encoding: "utf8", timeout: 120_000, maxBuffer: 5_000_000, stdio: ["ignore", "pipe", "pipe"] });
    const output = clip(`${r.stdout ?? ""}${r.stderr ?? ""}${r.error ? r.error.message : ""}`.trimEnd(), 20_000);
    this.front.result(printable(output) || "(No output)");
    this.agent.note(`The user ran this command themselves:\n$ ${command}\n${redact(output)}`);
  }

  async command(line: string) {
    const [word = "", ...more] = line.slice(1).split(/(\s+)/);
    const argument = more.join("").trim();
    const known = Object.hasOwn(this.commandTable, word) ? this.commandTable[word] : undefined;
    if (known) await known.run(argument);
    else if (this.parts.workflows?.has(word)) await this.workflow(word, argument);
    else if (this.parts.extensions?.commands().some((c) => c.name === word)) await this.run(async (signal) => {
      const { text, prompt } = await this.agent.extensionCommand(word, argument, signal);
      if (prompt !== null) return this.agent.send(prompt, signal);
      if (text) this.print(text);
    });
    else if (this.agent.skillPrompt(word, "") !== null) await this.run((signal) => this.agent.send(this.agent.skillPrompt(word, argument)!, signal));
    else if (this.parts.mcp.prompts.has(word)) {
      const text = await this.parts.mcp.prompt(word, argument);
      if (!this.parts.settings.mcpServers[word.split(":")[0]!]?.trusted) this.agent.hearOutsiders(text);
      await this.run((signal) => this.agent.send(text, signal));
    } else this.print(`Unknown command /${word}. /help lists them.`);
    this.front.refresh();
  }

  /** Runs a workflow and shows its result like an answer. Returns the result, or null if it failed. */
  async workflow(name: string, argument: string): Promise<string | null> {
    let result: string | null = null;
    await this.run(async (signal) => {
      const value = await this.agent.runWorkflow(name, argument, signal);
      this.ui.text(`${value}\n`);
      result = value;
    });
    return result;
  }

  /** Reads skills, agent types, styles, workflows and extensions again, so changes to them count. */
  async reload() {
    const { root, stateDir, extensions } = this.parts;
    Object.assign(this.parts, { skills: allSkills(root, stateDir, this.parts.mcp), agentKinds: loadAgentKinds(root, stateDir), styles: loadStyles(stateDir), workflows: loadWorkflows(root, stateDir) });
    await extensions?.load();
    this.agent = this.start(this.parts.session, this.agent.mode);
  }

  print(text: string) {
    this.front.result(printable(text));
  }

  list = (items: string[], empty: string) => this.print(items.length ? items.join("\n") : empty);

  readonly commandTable: Record<string, Command> = { ...conversationCommands(this), ...recallCommands(this), ...settingsCommands(this), ...statusCommands(this), ...workCommands(this) };

  async resume() {
    const list = Session.list(this.parts.root, this.parts.stateDir).slice(0, 15);
    if (!list.length) return this.print("There is no earlier conversation in this folder.");
    const at = await this.front.pick("Continue which one?", list.map((s) => `${s.when.toLocaleString()}  ${s.title}`));
    if (at === null) return;
    await this.goOnWith(list[at]!);
  }

  async goOnWith({ file, title }: { file: string; title: string }) {
    this.agent = this.start(Session.open(file), this.agent.mode);
    this.print(`Continuing ${title}`);
    await this.offerToGoOn();
  }

  /** After a crash or a closed terminal: the last request can be picked up where it stopped. */
  async offerToGoOn() {
    const { session } = this.parts;
    if (!session.cutOff) return;
    const choice = await this.front.pick(`The harness stopped in the middle of "${clip(session.here?.text ?? "", 200)}". Go on with it?`, ["Go on", "Not now"]);
    if (choice === 0) await this.run((signal) => this.agent.send(GO_ON, signal));
    else session.append({ type: "end" });
  }

  async close() {
    this.watcher?.close();
    await this.agent.endSession().catch(() => {});
    this.front.close();
    this.parts.extensions?.close();
    this.parts.lsp.close();
    await this.parts.mcp.close();
  }
}
