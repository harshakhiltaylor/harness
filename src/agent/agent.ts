// The agent loop: send the conversation, run the tools the model asks for, repeat.
import fs from "node:fs";
import path from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import { checksFor, type Mode, type Settings, STATE_DIR } from "../config/settings.ts";
import { type HookResult, runHooks } from "../extensions/hooks.ts";
import { asText, type Extensions } from "../extensions/custom.ts";
import type { Workflow } from "../extensions/workflows.ts";
import { type CallTool, queue, runScript } from "../scripts/process.ts";
import { sandboxAvailable } from "../safety/sandbox.ts";
import { answerTool } from "../tools/agent/answer.ts";
import { scriptTool, withoutLineNumbers } from "../tools/agent/script.ts";
import { foldersAbove, instructionsIn } from "./instructions.ts";
import { OwnSkills } from "../extensions/own-skills.ts";
import { type AgentKind, type Role, type Skill, skillText, type Style } from "../extensions/skills.ts";
import { imageBlock } from "../models/images.ts";
import {
  type Block, estimateTokens, type Message, type Model, ModelError, type ModelReply, TooLongError, type ToolSpec,
} from "../models/model.ts";
import { openEmbedder } from "../models/open.ts";
import { repairInput } from "../models/repair.ts";
import { isInside, isSecret, realPath } from "../safety/paths.ts";
import { isReadOnly, parseCommand } from "../safety/commands.ts";
import { type Action, address, addresses, approvalKey, decide, type Decision, guarded, matchCommand, mayUse, mcpApprovalKey, type Rules, webApprovalKey, within } from "../safety/permissions.ts";
import { clip, redact } from "../safety/text.ts";
import { recallTool } from "../tools/agent/recall.ts";
import { consultTool } from "../tools/agent/consult.ts";
import { onDemandTools } from "../tools/agent/on-demand.ts";
import { rememberTool } from "../tools/agent/remember.ts";
import { scheduleTool } from "../tools/agent/schedule.ts";
import { skillTool } from "../tools/agent/skill.ts";
import { type SubagentTask, subagentTool } from "../tools/agent/subagent.ts";
import { writeSkillTool } from "../tools/agent/write-skill.ts";
import { type LanguageServers, lspTool } from "../tools/code/lsp.ts";
import { Workspace } from "../tools/files/workspace.ts";
import { TOOLS } from "../tools/index.ts";
import { CodeMap, isCode, mapTool } from "../tools/search/map.ts";
import { CodeSearch, codeSearchTool } from "../tools/search/meaning.ts";
import { type Tool, toolSpec } from "../tools/tool.ts";
import { askTool } from "../tools/user/ask.ts";
import { planTool } from "../tools/user/plan.ts";
import { WEB_FETCH } from "../tools/web/fetch.ts";
import { webSearchTool } from "../tools/web/search.ts";
import { todoTool } from "../tools/user/todo.ts";
import { fit, pruned, textOf, transcript } from "./conversation.ts";
import { page } from "./html.ts";
import { judge } from "./judge.ts";
import { Memory } from "./memory.ts";
import { readSuggestions, type Suggestion } from "./pending.ts";
import { aside, CHECK_GOAL, DESCRIBE_BRANCH, handoff, review, SUBAGENT, SUMMARIZE, systemPrompt, VERIFY } from "./prompts.ts";
import { describeTask, type Schedule } from "./schedule.ts";
import type { Point, Session } from "./session.ts";
import type { Choose, ToolCall, UI } from "./types.ts";
import { type CheckResult, runCheck, runChecks } from "./checks.ts";
import { commitFiles, uncommitted } from "./commit.ts";
import type { Attempt } from "./race.ts";
import { type Span, Trace } from "./trace.ts";
import { applyBranch, branchChanges, createWorktree } from "./worktree.ts";

type ToolUse = Anthropic.Beta.BetaToolUseBlockParam;
type ToolResult = Anthropic.Beta.BetaToolResultBlockParam;

interface AgentOptions {
  model: Model;
  settings: Settings;
  session: Session;
  ui: UI;
  root: string;
  stateDir?: string;
  mode?: Mode;
  skills?: Map<string, Skill>;
  agentKinds?: Map<string, AgentKind>;
  mcpTools?: Tool[];
  lsp?: LanguageServers;
  schedule?: Schedule;
  /** Opens the model an agent type or auto mode asks for. */
  openModel?: (name: string) => Model;
  budget?: { usd: number };
  /** Commands and MCP tools the user approved for this session. */
  approvals?: string[];
  /** For subagents: shares the budget, approvals, undo history and background jobs. */
  parent?: Agent;
  workflows?: Map<string, Workflow>;
  extensions?: Extensions;
  /** Added to the normal tool set. */
  extraTools?: Tool[];
  /** Replaces the normal tool set. */
  tools?: Tool[];
  /** For subagents that work on their own copy of the project. */
  isolated?: boolean;
}

/** Tools are described only when needed once they'd take up more than this share of what the model can hold. */
const MAX_TOOL_SHARE = 0.1;
/** What a small model is always told about. It looks up the rest with FindTools. */
const MAIN_TOOLS = new Set(["Read", "Edit", "Write", "Glob", "Grep", "Bash", "Todo", "AskUser", "Plan", "Skill", "Answer"]);
/** Tools that act for the main agent, or only make sense there. */
const NOT_FOR_SUBAGENTS = new Set(["Agent", "Todo", "Skill", "WriteSkill", "AskUser", "Plan", "Remember", "Schedule", "Answer"]);
const GOAL_ROUNDS = 10;
/** Messages at the end whose tool output always stays: the latest steps. */
const KEEP_OUTPUT = 10;
/** Taking out less than this many tokens would cost a model's cache more than it saves. */
const WORTH_PRUNING = 4000;

/** A command that only shows something proves nothing about whether the code works. */
const looksOnly = (command: string) => {
  const parsed = parseCommand(command);
  return parsed !== null && isReadOnly(parsed);
};

/** How a subagent started by the harness itself differs from one the model asks for. */
interface Special {
  label?: string;
  model?: Model;
  /** Runs in its separate copy when it's done. */
  afterwards?(ws: Workspace, branch: string): Promise<void>;
}

export class Agent {
  mode: Mode;
  /** Shared with subagents and later conversations, so the spending limit covers everything. */
  readonly budget: { usd: number };
  readonly workspace: Workspace;
  model: Model;
  private rules: Rules;
  /** The model to use outside plan mode, as chosen by the user. */
  private base: Model;
  /** Took over the current request after the usual model got stuck. */
  private helper: Model | null = null;
  private workflows: Map<string, Workflow>;
  private extensions: Extensions | undefined;
  /** Addresses the user or an outside source mentioned, as opposed to ones the model put together. */
  private known = new Set<string>();
  /** Notes that went out with the latest request. */
  private told: string[] = [];
  /** The latest request hasn't had any answer. */
  private gotNothing = false;
  /** The last change that something was run after. */
  private tried: unknown;
  private trace: Trace | null;
  /** The request being worked on, and the tool call that runs inside it. */
  private span: Span | null = null;
  /** Folders whose instructions the model has been given. */
  private instructed = new Set<string>();
  /** Subagents at work in the background, by number. */
  private background = new Set<Promise<void>>();
  /** Stops those when the request they belong to ends. */
  private over = new AbortController();
  /** Ends the wait for those early. */
  private wake = () => {};
  private inLine: <T>(work: () => Promise<T>) => Promise<T>;
  private role: Role | null = null;
  /** The last change the checks have seen. */
  private checked: unknown;
  private lastCheck: CheckResult | null = null;
  private style: Style | null | undefined; // undefined: never chosen
  private notes: string[] = []; // told to the model with the next prompt
  private settings: Settings;
  private session: Session;
  private ui: UI;
  private parent: Agent | undefined;
  private skills: Map<string, Skill>;
  private agentKinds: Map<string, AgentKind>;
  private lsp: LanguageServers | undefined;
  private openModel: ((name: string) => Model) | undefined;
  private memory: Memory;
  private ownSkills: OwnSkills;
  private map: CodeMap;
  private search: CodeSearch;
  private ownTools: Tool[];
  private allMcpTools: Tool[] = [];
  /** MCP tools the model has to look up first. */
  private hidden = new Map<string, Tool>();
  /** Finished subagents, which can be asked to go on. */
  private subagents = new Map<number, Agent>();
  private subagentCount = 0;
  /** Which call each tool input came from. */
  private callIds = new WeakMap<object, string>();
  private steering: { from: "user" | "harness"; text: string }[] = [];
  /** Questions to the user wait for each other, even from subagents running side by side. */
  private lastQuestion: Promise<unknown> = Promise.resolve();
  private sessionHooksRan = false;
  private tools: Tool[] = [];
  private toolSpecs: ToolSpec[] = [];
  /** Size of the first `messages` messages, as last reported by the model. */
  private measured = { tokens: 0, messages: 0 };
  /** Lowered when a model turns out to fit less than it said. */
  private squeeze = 1;
  private stateDir: string;

  constructor(opts: AgentOptions) {
    this.model = this.base = opts.model;
    this.workflows = opts.workflows ?? new Map();
    this.extensions = opts.extensions;
    this.settings = opts.settings;
    this.session = opts.session;
    this.ui = opts.ui;
    this.parent = opts.parent;
    this.stateDir = opts.stateDir ?? STATE_DIR;
    this.budget = opts.parent?.budget ?? opts.budget ?? { usd: 0 };
    this.workspace = new Workspace(opts.root, opts.session, opts.isolated ? undefined : opts.parent?.workspace, !opts.isolated);
    this.mode = opts.mode ?? opts.settings.mode;
    this.inLine = queue(() => this.parallelLimit);
    this.rules = opts.parent?.rules ?? { ...opts.settings.permissions, approvedCommands: opts.approvals ?? [] };
    this.skills = opts.skills ?? new Map();
    this.agentKinds = opts.agentKinds ?? new Map();
    this.lsp = opts.lsp;
    this.openModel = opts.openModel;
    this.memory = new Memory(opts.root, this.stateDir, opts.settings.memoryLimit);
    this.ownSkills = new OwnSkills(this.stateDir);
    this.map = new CodeMap(opts.root);
    this.search = new CodeSearch(opts.root, this.stateDir, opts.settings.embedModel, openEmbedder(opts.settings));
    const choose: Choose = (q, signal) => this.inTurn(() => this.ui.choose(q, signal));
    this.trace = opts.parent ? opts.parent.trace : opts.settings.traces ? new Trace(opts.settings.traces, (text) => this.ui.info(text)) : null;
    for (const p of opts.session.points) this.know(p.text);
    this.ownTools = opts.tools ?? [
      ...TOOLS, mapTool(this.map, this.mayRead), codeSearchTool(this.search, this.mayRead, (text) => this.ui.info(text)), ...(opts.lsp ? [lspTool(opts.lsp, (p) => path.resolve(opts.root, p))] : []),
      todoTool((items) => this.ui.todos(items)), askTool(choose), planTool(choose, { get: () => this.mode, set: (mode) => (this.mode = mode) }),
      rememberTool(this.memory, {
        on: opts.settings.autoMemory, allowed: () => opts.settings.autoMemory && !this.heardOutsiders,
        saved: (note) => this.ui.info(`Remembered: ${note}`),
      }),
      skillTool(this.skills, this.usedSkill),
      writeSkillTool(this.ownSkills, this.skills),
      recallTool(opts.root, this.stateDir, () => this.session.file, () => this.hearOutsiders()),
      ...(this.agentKinds.size ? [subagentTool(this.agentKinds, (task, signal) => this.runSubagent(task, signal))] : []),
      ...(opts.settings.advisor ? [consultTool(opts.settings.advisor, (question, id, signal) => this.consult(question, opts.settings.advisor!, signal, id))] : []),
      ...(opts.schedule ? [scheduleTool(opts.schedule)] : []),
      ...(opts.settings.web ? [WEB_FETCH, ...(opts.settings.webSearchUrl ? [webSearchTool(opts.settings.webSearchUrl)] : [])] : []),
      ...(opts.settings.scripts && sandboxAvailable() ? [scriptTool((code, id, signal) => this.runCode(code, "", this.callIds.get(id), signal))] : []),
      ...(opts.extraTools ?? []),
    ];
    this.allMcpTools = opts.mcpTools ?? [];
    this.arrangeTools();
    if (this.mode !== "default") this.setMode(this.mode);
  }

  toolNames = () => [...this.tools.map((t) => t.name), ...this.hidden.keys(), ...this.model.ownTools];

  /** Decides which tools the model is told about, and which it looks up. Call again if the model's input limit changes. */
  arrangeTools() {
    // Claude has its own web tools, run by the API.
    const usual = this.ownTools.filter((t) => !this.model.paid || !["WebFetch", "WebSearch"].includes(t.name));
    this.tools = [...this.lookedUp(usual), ...this.mcpTools(this.allMcpTools)];
    if (this.hidden.size) this.tools.push(...onDemandTools([...this.hidden.values()]));
    if (this.extensions) this.tools.push(...this.extensions.tools(this.tools.map((t) => t.name), this.callTool("extension")));
    this.toolSpecs = this.tools.map(toolSpec);
  }

  /** Whether to tell the model only about the main tools. Small models lose too much room to the rest, and choose worse among many. */
  private get lean(): boolean {
    const { leanTools } = this.settings;
    const own = estimateTokens(this.ownTools.map(toolSpec));
    return !this.parent && (leanTools === "on" || (leanTools === "auto" && own > this.model.inputLimit * MAX_TOOL_SHARE));
  }

  /** The tools to describe, keeping the others aside to be looked up. */
  private lookedUp(tools: Tool[]): Tool[] {
    if (this.parent) return tools; // subagents are given their tools ready-made, and share the parent's to look up
    this.hidden = new Map();
    if (!this.lean) return tools;
    for (const t of tools) if (!MAIN_TOOLS.has(t.name)) this.hidden.set(t.name, t);
    return tools.filter((t) => MAIN_TOOLS.has(t.name));
  }

  /** Many MCP tools would crowd out the conversation, so then the model gets a way to search and use them instead. */
  private mcpTools(all: Tool[]): Tool[] {
    if (this.parent) return all;
    if (!this.lean && estimateTokens(all.map(toolSpec)) <= this.model.inputLimit * MAX_TOOL_SHARE) return all;
    for (const t of all) this.hidden.set(t.name, t);
    return [];
  }

  /** Passes on something the user typed while the agent was working. */
  steer(text: string) {
    this.steering.push({ from: "user", text });
    this.wake();
  }

  /** What the user typed too late to reach the model. */
  unread(): string[] {
    const left = this.steering.splice(0);
    this.notes.push(...left.filter((s) => s.from === "harness").map((s) => s.text));
    return left.filter((s) => s.from === "user").map((s) => s.text);
  }

  private takeSteering(): Block[] {
    return this.steering.splice(0).map((s) => ({ type: "text", text: s.from === "user" ? `[The user wrote this while you were working]\n${s.text}` : s.text }));
  }

  /** Waits for the user's earlier questions to be answered before asking another. */
  private inTurn<T>(ask: () => Promise<T>): Promise<T> {
    if (this.parent) return this.parent.inTurn(ask);
    const next = this.lastQuestion.then(ask, ask);
    this.lastQuestion = next.catch(() => {});
    return next;
  }

  /** Runs the user's hooks, then the extensions that listen for the event. */
  private async hook(event: keyof Settings["hooks"], details: Record<string, unknown> = {}): Promise<HookResult> {
    const all = { event, mode: this.mode, ...details };
    const first = await runHooks(this.settings.hooks[event], all, this.workspace.root);
    if (first.problem !== null || !this.extensions) return first;
    const second = await this.extensions.event(event, all);
    return { problem: second.problem, output: [first.output, second.output].filter(Boolean).join("\n") };
  }

  endSession = () => this.hook("sessionEnd");

  /** The user chose another model. */
  setModel(model: Model) {
    this.base = model;
    this.helper = null;
    this.switchTo(model);
  }

  private switchTo(model: Model) {
    this.model = model;
    this.measured = { tokens: 0, messages: 0 };
    this.squeeze = 1;
    this.arrangeTools();
  }

  /** Plan mode can have a model of its own, and a stuck model can have a helper. */
  private async useRightModel() {
    const { planModel } = this.settings;
    const wanted = this.helper ?? (this.mode === "plan" && planModel && this.openModel && !this.parent ? this.openModel(planModel) : this.role?.model && this.openModel ? this.openModel(this.role.model) : this.base);
    if (wanted === this.model) return;
    (await wanted.prepare()).forEach((w) => this.ui.info(w)); // such as code leaving this computer
    this.switchTo(wanted);
    this.ui.info(`Now using ${wanted.name}${this.helper ? "" : this.mode === "plan" ? " to plan" : ""}.`);
  }

  private get messages() {
    return this.session.messages;
  }

  /** How long the conversation is now, counting what was added since the model last measured it. */
  get contextTokens(): number {
    const { tokens, messages } = this.measured;
    const fixed = tokens ? 0 : estimateTokens(this.session.system) + estimateTokens(this.toolSpecs);
    const added = this.messages.slice(messages);
    return tokens + fixed + (added.length ? estimateTokens(added) : 0);
  }

  private get inputLimit() {
    return Math.floor(this.model.inputLimit * this.squeeze);
  }

  /** The size at which the conversation is summarized. */
  get compactAt(): number {
    return Math.min(this.settings.compactAtTokens, Math.floor(this.inputLimit * 0.85));
  }

  /** The most characters one tool result may take up: about a fifth of what the model can hold. */
  private get maxOutput() {
    return Math.min(110_000, Math.floor(this.inputLimit * 0.7));
  }

  permissions(): string[] {
    const { allow, ask, deny, approvedCommands } = this.rules;
    const part = (name: string, list: string[]) => list.map((r) => `${name}  ${r}`);
    return [...part("deny", deny), ...part("ask", ask), ...part("allow", allow), ...part("approved this session", approvedCommands!)];
  }

  forgetApprovals() {
    this.rules.approvedCommands!.length = 0;
  }

  private async runSubagent(task: SubagentTask, signal: AbortSignal, special: Special = {}): Promise<string> {
    if (task.continue !== undefined) {
      const earlier = this.subagents.get(task.continue);
      if (!earlier) throw new Error(`there is no subagent ${task.continue} to go on with`);
      if (earlier.working) throw new Error(`subagent ${task.continue} is still working; wait for its report`);
      if (!earlier.readOnlyKind) earlier.mode = this.mode;
      return earlier.report(task.prompt, signal);
    }
    const kind = this.agentKinds.get(task.type)!;
    if (task.worktree && this.mode === "plan") throw new Error("plan mode is read-only, so no copy can be made");
    if (task.worktree && task.schema) throw new Error("a subagent in a separate copy reports in words; leave out either worktree or schema");
    if (task.background) {
      const { background, ...rest } = task;
      this.callIds.set(rest, this.callIds.get(task) ?? "");
      const until = AbortSignal.any([signal, this.over.signal]);
      const work: Promise<void> = this.inLine(() => this.runSubagent(rest, until)).then(
        (report) => report, (err: Error) => `It failed: ${err.message}`,
      ).then((report) => {
        this.background.delete(work);
        if (!until.aborted) this.ui.info(`The background subagent "${task.description}" is done.`);
        this.steering.push({ from: "harness", text: `[harness] The background subagent "${task.description}" is done. Its report:\n${clip(report, this.maxOutput)}` });
      });
      this.background.add(work);
      return "Started in the background. Go on with something else. You get its report when it's done, so don't do its work yourself.";
    }
    const id = ++this.subagentCount;
    const copy = task.worktree ? await createWorktree(this.workspace.root, `${id}-${Date.now().toString(36)}`) : null;
    const root = copy?.root ?? this.workspace.root;
    const label = special.label ?? `${kind.name} ${id}`;
    const agent = { label, call: this.callIds.get(task) };
    const allowed = kind.tools;
    const model = special.model ?? (kind.model && this.openModel ? this.openModel(kind.model) : this.base);
    const answer = task.schema ? answerTool(task.schema) : null;
    const forChild = (t: Tool) =>
      !t.mainOnly && !NOT_FOR_SUBAGENTS.has(t.name) &&
      !(copy && ["Lsp", "CodeMap", "CodeSearch"].includes(t.name)) && // these know only the original files
      (!allowed || allowed.some((pattern) => matchCommand(pattern, t.name)));
    const lookUp = new Map([...this.hidden].filter(([, t]) => forChild(t)));
    if (model !== this.model) (await model.prepare()).forEach((w) => this.ui.info(w)); // such as code leaving this computer
    const child = new Agent({
      model,
      settings: this.settings,
      root,
      stateDir: this.stateDir,
      parent: this,
      isolated: copy !== null,
      ...(this.extensions ? { extensions: this.extensions } : {}),
      openModel: this.openModel,
      // Edits in a copy can't touch the project's files, so they don't need asking. Commands still do.
      mode: kind.readOnly ? "plan" : copy && this.mode === "default" ? "acceptEdits" : this.mode,
      session: this.session.forSubagent([systemPrompt(root), SUBAGENT, kind.trusted ? kind.prompt : ""].filter(Boolean).join("\n\n")),
      // No Agent tool, so subagents can't start more of themselves.
      tools: [
        ...this.tools.filter((t) => forChild(t) && !["FindTools", "UseTool"].includes(t.name)), ...(lookUp.size ? onDemandTools([...lookUp.values()]) : []),
        ...(copy ? [mapTool(new CodeMap(root), this.mayRead), codeSearchTool(new CodeSearch(root, this.stateDir), this.mayRead, () => {})] : []), ...(answer ? [answer.tool] : [])],
      ui: {
        ...this.ui,
        text: () => {}, // the report is shown when it finishes
        progress: () => {},
        info: () => {},
        toolStart: (call) => this.ui.toolStart({ ...call, agent }),
        toolEnd: (call, ok, output) => this.ui.toolEnd({ ...call, agent }, ok, output),
        ask: (q, s) => this.ui.ask({ ...q, agent: label }, s),
      },
    });
    child.readOnlyKind = kind.readOnly;
    child.hidden = lookUp;
    // A project's agent type is advice from the project, so it goes where project instructions go.
    const asked = answer ? `${task.prompt}\n\n[harness] ${answer.request}` : task.prompt;
    const prompt = kind.trusted || !kind.prompt ? asked : `<project-instructions>\n${kind.prompt}\n</project-instructions>\n\n${asked}`;
    const asJson = async () => {
      for (let i = 0; !answer!.given() && !signal.aborted && i < 2; i++) await child.report(`[harness] ${answer!.request}`, signal);
      const given = answer!.given();
      if (!given) throw new Error("the subagent gave no answer that fits the schema");
      return JSON.stringify(given.value);
    };
    if (!copy) {
      const report = await child.report(prompt, signal);
      this.subagents.set(id, child);
      if (answer) return asJson();
      return `${report}\n\n[harness] This was subagent ${id}.`;
    }
    let report = "";
    try {
      report = await child.report(`${prompt}\n\n[harness] You are in a separate copy of the last commit. Ignored files aren't in it, except installed packages, which you can't change.`, signal);
      await special.afterwards?.(child.workspace, copy.branch);
    } finally {
      child.workspace.jobs.stopAll();
      report += `\n\n[harness] ${await copy.finish(task.description)}`;
    }
    return report;
  }

  private get parallelLimit() {
    return this.settings.parallel ?? (this.base.paid ? 4 : 1);
  }

  /** Something from the web or an outside tool is in this conversation, or in the one that started it. */
  get heardOutsiders(): boolean {
    return this.session.outsiders || (this.parent?.heardOutsiders ?? false);
  }

  /** Call this when text from the web or an outside tool gets into the conversation. */
  hearOutsiders(text = "") {
    if (!this.session.outsiders) this.session.append({ type: "outsiders" });
    this.know(text);
    this.parent?.hearOutsiders(text);
  }

  private know(text: string) {
    for (const a of addresses(text)) if (this.known.size < 20_000) this.known.add(a);
  }

  private knows = (a: string): boolean => this.known.has(a) || (this.parent?.knows(a) ?? false);

  private trusts = (server: string): boolean => this.settings.mcpServers[server]?.trusted ?? false;

  /** Whether what comes back from this is someone else's text. */
  private fromOutside = (a: Action) => a.kind === "web" || a.kind === "search" || (a.kind === "bash" && a.network === "internet") || (a.kind === "mcp" && !this.trusts(a.tool.split("__")[1]!));

  /** Lets a script or extension use the main agent's tools, with the same checks, log and display as the model's own calls. */
  private callTool(label: string, shownUnder?: string): CallTool {
    let count = 0;
    return async (name, input, signal) => {
      if (["Script", "Answer"].includes(name)) throw new Error(`${name} can't be called from here`);
      if (name === "Agent" && input && typeof input === "object") input = { ...input, background: false }; // it waits for the report anyway
      const call: ToolUse = { type: "tool_use", id: `${shownUnder ?? label}-${++count}-${Date.now().toString(36)}`, name, input: input as object };
      const work = () => this.runTool(call, signal, true, { label, call: shownUnder });
      // Subagents take turns, so a script that starts fifty doesn't swamp the model's server.
      const { ok, output } = await (name === "Agent" ? this.inLine(work) : work());
      if (!ok) throw new Error(output);
      return name === "Read" ? withoutLineNumbers(output) : output;
    };
  }

  /** Runs a script and describes what came of it. */
  private async runCode(code: string, args: string, shownUnder: string | undefined, signal: AbortSignal): Promise<string> {
    const logs: string[] = [];
    const value = await runScript(code, { args, signal, callTool: this.callTool("script", shownUnder), log: (text) => void logs.push(text) })
      .catch((err: Error) => {
        throw new Error([...logs, err.message].join("\n"));
      });
    return [...logs, asText(value)].filter(Boolean).join("\n") || "(It returned nothing.)";
  }

  /** The user started a workflow. Returns what it returned; the model hears about it with the next request. */
  async runWorkflow(name: string, args: string, signal: AbortSignal): Promise<string> {
    const { code } = this.workflows.get(name)!;
    this.session.append({ type: "prompt", text: `/${name} ${args}`.trim() }); // so /undo and /rewind can go back to before it
    const said = (text: string) => this.ui.info(text);
    const value = asText(await runScript(code, { args, signal, callTool: this.callTool(name), log: said }).finally(() => this.session.append({ type: "end" }))) || "Done.";
    this.notes.push(`The user ran the workflow /${name} ${args}. Its result:\n${clip(value, this.maxOutput)}`);
    return value;
  }

  workflowNames = () => [...this.workflows.values()].map((w) => ({ name: w.name, about: w.description }));

  /** Runs a command added by an extension. */
  extensionCommand = (name: string, args: string, signal: AbortSignal) => this.extensions!.command(name, args, this.callTool(name), signal);

  private named = (name: string): Model => (name === this.base.name ? this.base : this.openModel!(name));

  /** Asks another model, which can look at the project but not change it. */
  async consult(question: string, name: string, signal: AbortSignal, id: object = {}): Promise<string> {
    const task = { type: "explore", description: `ask ${name}`, prompt: `Give a second opinion. Look at the code yourself instead of relying on what you're told. Say what you would do and why, and what could go wrong. Be direct if the plan is bad.\n\n${question}` };
    this.callIds.set(task, this.callIds.get(id) ?? "");
    return this.runSubagent(task, signal, { label: name, model: this.named(name) });
  }

  /** One attempt in a race: does the task in a copy of the project, then runs the checks there. */
  async attempt(prompt: string, model: string, number: number, signal: AbortSignal): Promise<Attempt> {
    const start = Date.now();
    let checks: CheckResult | null = null;
    let branch = "";
    const commands = checksFor(this.settings, this.workspace.root);
    const task = { type: "general", description: `attempt ${number}`, prompt, worktree: true };
    const report = await this.inLine(() => this.runSubagent(task, signal, {
      label: `attempt ${number}`, model: this.named(model),
      afterwards: async (ws, name) => {
        branch = name;
        checks = commands && !signal.aborted ? await runChecks(commands, ws, signal, () => {}) : null;
      },
    })).catch((err: Error) => {
      if (signal.aborted) throw err;
      return `It failed: ${err.message}`;
    });
    const changes = branch ? await branchChanges(this.workspace.root, branch) : null;
    return { number, model, branch: changes?.stat ? branch : null, stat: changes?.stat ?? "", checks, report, seconds: Math.round((Date.now() - start) / 1000) };
  }

  /** Puts the changes of an attempt into the project's files. /undo takes them back. */
  async adopt(a: Attempt, task: string): Promise<void> {
    this.session.append({ type: "prompt", text: `/race ${task}` });
    try {
      await this.workspace.whileTracking("/race", () => applyBranch(this.workspace.root, a.branch!));
      this.checked = this.session.changes.at(-1); // they ran on this version already
      this.notes.push(`The user had several models try this: ${clip(task, 2000)}\nThey chose the result of ${a.model}, and its changes are in the project now. Its report:\n${clip(a.report, Math.min(8000, this.maxOutput))}`);
    } finally {
      this.session.append({ type: "end" });
    }
  }

  /** Works in rounds until a command succeeds, or a separate check finds the goal reached. Returns whether it was. */
  pursue = (goal: string, command: string | null, signal: AbortSignal): Promise<boolean> =>
    this.inRounds(goal, command, signal).finally(() => (this.commitAs = ""));

  private async inRounds(goal: string, command: string | null, signal: AbortSignal): Promise<boolean> {
    if (this.mode === "plan") throw new Error("Plan mode changes nothing, so it can't reach a goal. Use /mode first.");
    let prompt = `${goal}\n\n[harness] This is a goal. Keep working until all of it is reached. ${command ? `It counts as reached when this command succeeds: ${command}` : "Someone else checks the result against the project, so don't report anything you didn't verify."}`;
    this.commitAs = goal;
    let before = "";
    for (let round = 1; round <= GOAL_ROUNDS; round++) {
      const last = this.session.changes.at(-1);
      const answer = await this.send(prompt, signal);
      if (!answer || signal.aborted) return false; // it said why
      this.ui.text("\n");
      const missing = await this.missing(goal, command, signal);
      if (signal.aborted) return false;
      if (missing === null) return this.ui.info(`Goal reached after ${round} round${round > 1 ? "s" : ""}.`), true;
      if (missing === before && this.session.changes.at(-1) === last) return this.ui.info(`Stopped: no progress in the last round. Still missing: ${clip(missing, 1000)}`), false;
      before = missing;
      if (round < GOAL_ROUNDS) this.ui.info(`Goal not reached yet (round ${round} of ${GOAL_ROUNDS}): ${clip(missing.trim().split("\n").at(-1)!, 200)}`);
      prompt = `[harness] The goal isn't reached yet. ${command ? `The command failed:` : "What is missing:"}\n${missing}\n\nKeep working on it. If what you tried didn't help, try something else. The goal:\n${goal}`;
    }
    this.ui.info(`Stopped: the goal wasn't reached in ${GOAL_ROUNDS} rounds.`);
    return false;
  }

  /** What still keeps a goal from being reached, or null. */
  private async missing(goal: string, command: string | null, signal: AbortSignal): Promise<string | null> {
    if (command) {
      const { passed, output } = await runCheck(command, this.workspace, signal);
      return passed ? null : redact(clip(output, 12_000)) || "It printed nothing.";
    }
    const schema = { type: "object", properties: { reached: { type: "boolean" }, missing: { type: "string", description: "What is left to do, with files and lines. Empty if the goal is reached." } }, required: ["reached", "missing"] };
    const verdict = JSON.parse(await this.runSubagent({ type: "explore", description: "check the goal", prompt: `${CHECK_GOAL}\n\nThe goal:\n${goal}`, schema }, signal, { label: "goal check" }));
    return verdict.reached ? null : verdict.missing || "The check didn't say.";
  }

  /** What another conversation needs to know to go on with this goal. */
  async handoff(goal: string, signal: AbortSignal): Promise<string> {
    const reply = await this.request([...this.messages, { role: "user", content: handoff(goal) }], signal, false);
    this.measured = { tokens: 0, messages: 0 };
    return textOf(reply.content).trim();
  }

  /** Runs the user's checks if this request changed files. Returns what the model should fix, or "". */
  private async runOwnChecks(signal: AbortSignal): Promise<string> {
    const checks = this.parent ? null : checksFor(this.settings, this.workspace.root);
    const last = this.session.changes.at(-1);
    if (!checks || !last || last === this.checked || last.turn !== this.session.turn) return "";
    this.lastCheck = await runChecks(checks, this.workspace, signal, (text) => this.ui.info(text));
    this.checked = this.session.changes.at(-1); // with what the formatter changed
    if (this.lastCheck) this.ui.info(`Checks: ${this.lastCheck.summary}.`);
    return redact(this.lastCheck?.problem ?? "");
  }

  /** The model changed code in this request and hasn't run anything since. */
  private untried(): boolean {
    if (!this.settings.verify || this.parent || !sandboxAvailable() || checksFor(this.settings, this.workspace.root) || !this.tools.some((t) => t.name === "Bash")) return false;
    const { changes, turn } = this.session;
    return changes.slice(changes.findLastIndex((c) => c === this.tried) + 1).some((c) => c.turn === turn && !c.by && isCode(c.file));
  }

  /** Answers a question about the work without becoming part of it, even while it goes on. */
  async aside(question: string, signal: AbortSignal): Promise<string> {
    // While tools run, the call is there but not its result, so the question goes before it.
    const pending = this.messages.at(-1)?.role === "assistant" && JSON.stringify(this.messages.at(-1)!.content).includes('"type":"tool_use"');
    const sofar = pending ? this.messages.slice(0, -1) : this.messages;
    const last = sofar.at(-1);
    const ask: Block = { type: "text", text: aside(question) };
    const messages: Message[] = last?.role === "user"
      ? [...sofar.slice(0, -1), { role: "user", content: [...(typeof last.content === "string" ? [{ type: "text" as const, text: last.content }] : last.content), ask] }]
      : [...sofar, { role: "user", content: [ask] }];
    const reply = await this.request(messages, signal, false);
    return redact(textOf(reply.content).trim());
  }

  /**
   * What this conversation taught that's worth a note or a skill. Nothing is saved: the user decides.
   * The usual model reads the conversation as it is, which its cache has already. Another one, such as a cheaper reviewModel, gets it as text.
   */
  async review(signal: AbortSignal): Promise<Suggestion[]> {
    const ask = review(this.memory.notes(), [...this.skills.keys()]);
    const { reviewModel } = this.settings;
    const model = reviewModel && this.openModel && reviewModel !== this.model.name ? this.openModel(reviewModel) : this.model;
    if (model !== this.model) await model.prepare();
    const messages: Message[] = model === this.model
      ? [...this.messages, { role: "user", content: ask }]
      : [{ role: "user", content: `<conversation>\n${clip(transcript(this.messages), Math.floor(model.inputLimit * 2))}\n</conversation>\n\n${ask}` }];
    const reply = await this.request(messages, signal, false, model);
    const notes = new Set(this.memory.notes());
    return readSuggestions(textOf(reply.content)).filter((s) => (s.kind === "note" ? !notes.has(s.text) : !this.skills.has(s.name)));
  }

  /** What takes up room in the conversation, largest first. */
  filling(): { what: string; tokens: number }[] {
    const sizes = new Map<string, number>([["tools and instructions of the harness", estimateTokens(this.session.system) + estimateTokens(this.toolSpecs)]]);
    const add = (what: string, part: unknown) => sizes.set(what, (sizes.get(what) ?? 0) + estimateTokens(part));
    const names = new Map<string, string>();
    for (const m of this.messages) {
      if (typeof m.content === "string") add(m.role === "user" ? "requests, project instructions and summaries" : "answers", m.content);
      else for (const b of m.content) {
        if (b.type === "tool_use") names.set(b.id, b.name);
        if (b.type === "tool_use") add(`${b.name} calls`, b.input);
        else if (b.type === "tool_result") add(`${names.get(b.tool_use_id) ?? "tool"} results`, b.content);
        else add(m.role === "user" ? "requests, project instructions and summaries" : b.type === "text" ? "answers" : "thinking", b);
      }
    }
    return [...sizes].map(([what, tokens]) => ({ what, tokens })).sort((a, b) => b.tokens - a.tokens);
  }

  /** Forgets the latest request if it was interrupted before anything came of it. Says whether it did. */
  withdraw(): boolean {
    if (!this.gotNothing || this.steering.length || !this.session.here) return false;
    this.gotNothing = false;
    this.notes = [...this.told, ...this.notes];
    this.session.append({ type: "rewind", turn: this.session.turn });
    return true;
  }

  /** Works in a role from now on, or in none. */
  setRole(role: Role | null) {
    if (!role && !this.role) return;
    this.role = role;
    if (this.messages.length) this.notes.push(role ? this.describeRole(role) : "The user ended your role. Nothing is limited by it any more.");
  }

  private describeRole(role: Role): string {
    const limits = [role.tools && `you can use only these tools: ${role.tools.join(", ")}`, role.files && `you can change only files that match: ${role.files.join(", ")}`].filter(Boolean);
    // A project's role is advice from the project, like its other instructions.
    const tag = role.trusted ? "role" : "project-instructions";
    return `The user gave you the role "${role.name}"${limits.length ? `; ${limits.join("; ")}` : ""}.\n<${tag}>\n${role.prompt}\n</${tag}>`;
  }

  get roleName(): string {
    return this.role?.name ?? "";
  }

  private get limits(): Role | null {
    return this.parent ? this.parent.limits : this.role;
  }

  /** An overview of the code, as the CodeMap tool gives it. */
  codeMap = (focus: string) => this.map.draw(focus, this.mayRead);

  private readOnlyKind = false;
  private working = false;

  /** For subagents: works on a request and describes the outcome, including anything that cut it short. */
  private async report(prompt: string, signal: AbortSignal): Promise<string> {
    const problems: string[] = [];
    this.ui.info = (message) => void problems.push(message);
    this.working = true;
    const answer = await this.send(prompt, signal).finally(() => (this.working = false));
    return [answer, ...problems.map((p) => `[harness] ${p}`)].filter(Boolean).join("\n\n") || "The subagent returned nothing.";
  }

  /** The user typed /name: runs that skill, or returns null if there isn't one. */
  skillPrompt(name: string, args: string): string | null {
    const skill = this.skills.get(name);
    if (skill?.outside) this.hearOutsiders(skill.body);
    if (skill) this.usedSkill(skill);
    return skill ? `${skillText(skill, args)}\n\nFollow the skill above.` : null;
  }

  /** Skills the agent made are put away when nobody uses them. */
  private usedSkill = (skill: Skill) => {
    if (skill.madeByAgent) this.ownSkills.used(skill.name);
  };

  setMode(mode: Mode) {
    this.mode = mode;
    this.notes.push(
      mode === "plan"
        ? "Permission mode is now plan: explore with read-only tools, then submit a plan with the Plan tool. Changes are refused until the user approves it."
        : `Permission mode is now ${mode}.`,
    );
  }

  /** How answers should be written from now on, or null for the normal way. */
  setStyle(style: Style | null) {
    this.style = style;
    // The first request says it along with everything else the model should know.
    if (this.messages.length) this.notes.push(style ? `The user chose a style for your answers, "${style.name}":\n${style.text}` : "The user wants your answers in the normal style again.");
  }

  undo(commands = true): string[] {
    const report = this.workspace.undo(undefined, false, commands);
    if (report.length) this.notes.push(`The user undid your last file changes: ${report.join("; ")}.`);
    return report;
  }

  redo(): string[] {
    const report = this.workspace.redo();
    if (report.length) this.notes.push(`The user brought back the changes they had undone: ${report.join("; ")}.`);
    return report;
  }

  transcript = () => transcript(this.messages);
  page = () => page(this.messages, { title: this.session.points[0]?.text.split("\n")[0]!.slice(0, 100) ?? "Conversation", model: this.model.name });

  /** Something for the model to know, told with the next request. */
  note(text: string) {
    this.notes.push(text);
  }

  lastAnswer = () => textOf(this.messages.findLast((m) => m.role === "assistant" && textOf(m.content).trim())?.content ?? "");

  points = (): Point[] => this.session.points;

  /** Goes back to just before a request, for the files, the conversation, or both. */
  rewind(turn: number, what: { files: boolean; conversation: boolean; commands?: boolean }): string[] {
    const report = what.files ? this.workspace.undo(turn, what.conversation, what.commands) : [];
    if (what.conversation) {
      this.session.append({ type: "rewind", turn });
      this.moved(what.files);
    } else if (report.length) this.notes.push(`The user undid file changes: ${report.join("; ")}.`);
    return report;
  }

  /** Goes to the end of a request on any branch, and makes the files as they were then if asked. */
  go(turn: number, files: boolean, commands = true): string[] {
    const report = files ? this.workspace.switchTo(this.session.editsUpTo(turn), commands) : [];
    this.session.append({ type: "go", turn, files });
    this.moved(files);
    return report;
  }

  /** What was tried since an earlier request, in the model's words, to take along to another branch. */
  async describeBranch(signal: AbortSignal): Promise<string> {
    const reply = await this.request([...this.messages, { role: "user", content: DESCRIBE_BRANCH }], signal, false);
    this.measured = { tokens: 0, messages: 0 };
    return textOf(reply.content).trim();
  }

  /** The conversation is at another point now. Says again what the model may have missed there. */
  private moved(files: boolean) {
    this.workspace.forgetSeen();
    this.instructed.clear();
    this.measured = { tokens: 0, messages: 0 };
    this.notes = [];
    if (this.style !== undefined) this.setStyle(this.style);
    if (this.role) this.notes.push(this.describeRole(this.role));
    this.setMode(this.mode); // the message that announced it may be gone
    if (!files) this.notes.push("Files may have changed since this point in the conversation. Read them again before editing.");
  }

  /** Works on a request until it's done. Returns the final answer, or "" if it stopped early. */
  async send(prompt: string, signal: AbortSignal): Promise<string> {
    this.over = new AbortController();
    const mine = this.settings.autoCommit && !this.parent ? await uncommitted(this.workspace.root) : null;
    this.lastCheck = null;
    if (!this.parent) this.know(prompt);
    const span = this.span = this.trace?.start(`invoke_agent ${this.parent ? "subagent" : "harness"}`, this.parent?.span ?? null, {
      "gen_ai.operation.name": "invoke_agent", "gen_ai.agent.name": this.parent ? "subagent" : "harness", "gen_ai.conversation.id": path.basename(this.session.file, ".jsonl"),
    }) ?? null;
    let problem = "it stopped early";
    try {
      const answer = await this.work(prompt, signal);
      if (answer) problem = "";
      if (mine && answer && !signal.aborted) await this.commit(mine, prompt);
      return answer;
    } finally {
      this.over.abort(); // nothing goes on, or asks for approval, once the user has the prompt back
      await Promise.all(this.background);
      this.session.append({ type: "end" });
      span?.end({}, problem);
      if (!this.parent) {
        void this.trace?.send();
        if (signal.aborted) void this.hook("interrupt", { prompt });
      }
    }
  }

  /** What to call the commits while working towards a goal. */
  private commitAs = "";

  private async commit(before: Set<string>, prompt: string) {
    const files = [...new Set(this.session.changes.filter((c) => c.turn === this.session.turn).map((c) => c.file))];
    if (!files.length) return;
    if (this.lastCheck && !this.lastCheck.passed) return this.ui.info("Not committed, because the checks fail.");
    const said = await commitFiles(this.workspace.root, files, before, this.commitAs || /^<skill name="([^"]+)"/.exec(prompt)?.[1]?.replace(/^/, "Run /") || prompt).catch((err: Error) => `Not committed: ${err.message}`);
    if (said) this.ui.info(said);
  }

  private async work(prompt: string, signal: AbortSignal): Promise<string> {
    const turnStart = this.messages;
    const stop = (why: string) => (this.ui.info(why), "");
    let fromHooks = "";
    if (!this.parent) {
      if (!this.sessionHooksRan) fromHooks = (await this.hook("sessionStart")).output;
      this.sessionHooksRan = true;
      const { problem, output } = await this.hook("promptSubmit", { prompt });
      if (problem !== null) return stop(`A hook blocked this request: ${problem}`);
      fromHooks = [fromHooks, output].filter(Boolean).join("\n");
    }
    const parts = [...this.notes.map((n) => `[harness] ${n}`), prompt];
    if (this.messages.length === 0) parts.unshift(...this.introduction());
    let images: Block[] = [];
    if (!this.parent) {
      const attached = await this.mentionedFiles(prompt, signal);
      parts.push(...attached.texts);
      images = attached.images;
      this.session.append({ type: "prompt", text: prompt });
    }
    if (fromHooks) parts.push(`<hook-output>\n${clip(redact(fromHooks), 10_000)}\n</hook-output>`);
    this.told = this.notes;
    this.notes = [];
    this.gotNothing = !this.parent;
    const text = parts.join("\n\n");
    this.add({ role: "user", content: images.length ? [{ type: "text", text }, ...images] : text });

    const failures = new Map<string, number>();
    const repeats = new Map<string, { output: string; times: number }>();
    let emptyReplies = 0;
    let sentBack = 0;
    let fixes = 0;
    let remindedToVerify = false;
    let compactions = 0;
    let badJson = 0;
    this.helper = null;

    for (let turn = 0; ; turn++) {
      if (signal.aborted) return stop("Interrupted.");
      await this.useRightModel();
      if (turn >= this.settings.maxTurns) {
        return stop(`Stopped: reached the limit of ${this.settings.maxTurns} steps for one request.`);
      }
      if (this.settings.pruneOutput && this.contextTokens > this.compactAt / 2) this.prune(KEEP_OUTPUT, WORTH_PRUNING);
      if (this.contextTokens > this.compactAt) {
        if (++compactions > 3) return stop("Stopped: the conversation keeps refilling right after being summarized.");
        if (!(await this.compact(signal, prompt))) return "";
      }

      let reply: ModelReply;
      try {
        reply = await this.request(this.messages, signal, true);
        badJson = 0;
      } catch (err) {
        if (signal.aborted) return stop("Interrupted.");
        if (err instanceof TooLongError && compactions < 3) {
          this.squeeze *= 0.7;
          compactions++;
          if (!(await this.compact(signal, prompt))) return "";
          continue;
        }
        // Not an API error: the stream dropped or a tool input wasn't valid JSON. Ask again.
        if (!(err instanceof Anthropic.APIError) && !(err instanceof LimitError) && !(err instanceof ModelError) && badJson++ < 2) continue;
        throw err;
      }

      this.gotNothing = false;
      if (reply.stop === "refusal") {
        // Keeping the refused exchange would likely get every later request refused as well.
        this.replace(turnStart);
        return stop(`The model declined this request. ${reply.refusal ?? ""}`.trim());
      }

      for (const b of reply.content) {
        if (b.type !== "server_tool_use") continue; // web tools: already run by the API
        const call = { id: b.id, name: b.name, preview: JSON.stringify(b.input), parallel: false };
        this.ui.toolStart(call);
        this.ui.toolEnd(call, true, "");
        this.hearOutsiders();
        this.session.audit({ tool: b.name, input: b.input, mode: this.mode, allowed: true, reason: "web is on in settings", by: "policy" });
      }
      const calls = reply.content.filter((b): b is ToolUse => b.type === "tool_use");
      if (calls.length === 0) {
        if (reply.content.length) this.add({ role: "assistant", content: reply.content });
        if (reply.stop === "pause_turn") continue;
        if (reply.stop !== "end_turn") this.ui.info(`The reply was cut short (${reply.stop}).`);
        else if (!this.model.paid && !textOf(reply.content).trim() && emptyReplies++ < 2) {
          this.add({ role: "user", content: "[harness] Your reply was empty. Continue with the task, or say what you found if it's done." });
          continue;
        }
        // Its report may change the answer.
        if (!this.steering.length && this.background.size) {
          this.ui.info("Waiting for a background subagent.");
          await new Promise<void>((resolve) => {
            this.wake = resolve;
            signal.addEventListener("abort", () => resolve(), { once: true });
            void Promise.race(this.background).then(() => resolve());
          });
          if (signal.aborted) return stop("Interrupted.");
        }
        const goOn = () => textOf(reply.content) && this.ui.text("\n\n"); // keeps this answer apart from the next
        if (this.steering.length) {
          goOn();
          this.add({ role: "user", content: this.takeSteering() });
          continue;
        }
        const failed = await this.runOwnChecks(signal);
        if (signal.aborted) return stop("Interrupted.");
        if (failed && fixes++ < checksFor(this.settings, this.workspace.root)!.rounds) {
          goOn();
          this.add({ role: "user", content: `[harness] You changed files, so the user's checks ran. ${failed}\n\nFix the cause. If it isn't from your changes, or can't be fixed here, say so and finish.` });
          continue;
        }
        if (!remindedToVerify && this.untried()) {
          remindedToVerify = true;
          goOn();
          this.add({ role: "user", content: VERIFY });
          continue;
        }
        const { problem } = await this.hook(this.parent ? "subagentStop" : "stop", { reply: textOf(reply.content) });
        if (problem !== null && sentBack++ < 3) {
          goOn();
          this.add({ role: "user", content: `[hook] ${redact(problem)}` });
          continue;
        }
        // Only what came after the last tool: earlier text is commentary.
        const last = reply.content.findLastIndex((b) => b.type !== "text" && b.type !== "thinking");
        return reply.content.slice(last + 1).map((b) => (b.type === "text" ? b.text : "")).join("");
      }

      this.session.append({ type: "doing", content: reply.content });
      const results: ToolResult[] = [];
      let stuck = "";
      const outcomes = await this.runCalls(calls, reply, signal);
      for (const [n, call] of calls.entries()) {
        const { ok, output } = outcomes[n]!;
        const key = call.name + JSON.stringify(call.input);
        const before = repeats.get(key);
        const times = ok && before?.output === output && call.name !== "Job" ? before.times + 1 : 1;
        repeats.set(key, { output, times });
        const hint = times >= 3 ? `\n[harness] You've made this exact call ${times} times with the same result. Try something else, or finish.` : "";
        if (times >= 8) stuck = "Stopped: the model keeps making the same tool call.";
        // After an edit, running the same test again is progress, not a loop.
        if (ok && times === 1 && (call.name === "Edit" || call.name === "Write")) {
          repeats.clear();
          repeats.set(key, { output, times });
        }
        results.push({ type: "tool_result", tool_use_id: call.id, content: output + hint, is_error: !ok });
        const failed = ok ? 0 : (failures.get(key) ?? 0) + 1;
        failures.set(key, failed);
        if (failed >= 3) stuck = "Stopped: the same tool call failed three times.";
      }
      // Saved together: a tool call without its result would make the conversation unusable.
      this.add({ role: "assistant", content: reply.content }, { role: "user", content: [...results, ...this.takeSteering()] });
      if (stuck) {
        if (!(await this.getHelp(stuck, signal))) return stop(stuck);
        failures.clear();
        repeats.clear();
      }
    }
  }

  /** Offers the rest of the request to a stronger model. Returns false if there is none, or the user doesn't want it. */
  private async getHelp(problem: string, signal: AbortSignal): Promise<boolean> {
    const { escalateTo } = this.settings;
    if (!escalateTo || !this.openModel || this.parent || this.helper || this.model.name === escalateTo) return false;
    const options = [`Yes, let ${escalateTo} finish this request`, "No, stop here"];
    const question = `${this.model.name} is stuck. Hand this request to ${escalateTo}? It gets the whole conversation, including the code in it.`;
    if ((await this.inTurn(() => this.ui.choose({ question, detail: problem, options }, signal))) !== options[0]) return false;
    this.helper = this.openModel(escalateTo);
    this.add({ role: "user", content: `[harness] Another model worked on this until now and got stuck (${problem}). You're taking over. Look at what it tried, find out why that didn't work, and take a different approach. The request was:\n${clip(this.session.points.at(-1)?.text ?? "", 10_000)}` });
    return true;
  }

  /** The latest messages, to keep as they are when the rest is summarized: whole steps, up to a quarter of what fits. */
  private recent(): Message[] {
    const limit = Math.min(20_000, this.compactAt / 4);
    let size = 0;
    let from = this.messages.length;
    for (let i = this.messages.length - 1; i > 0; i--) {
      const m = this.messages[i]!;
      if ((size += estimateTokens(m)) > limit) break;
      // A result can't be without its call.
      if (m.role === "assistant" || typeof m.content === "string" || !m.content.some((b) => b.type === "tool_result")) from = i;
    }
    return this.messages.slice(from).flatMap((m): Message[] => {
      if (typeof m.content === "string") return [m];
      const content = m.content.filter((b) => b.type !== "thinking" && b.type !== "redacted_thinking"); // only valid in the original conversation
      return content.length ? [{ ...m, content }] : [];
    });
  }

  /**
   * Takes long tool output out of the conversation, apart from the latest steps. Summarizing loses details and costs a request,
   * so doing this first puts that off. Returns about how many tokens it freed, or 0 if that would be less than `least`.
   */
  prune(keep = KEEP_OUTPUT, least = 0): number {
    const { messages, freed, calls } = pruned(this.messages, Math.max(1, this.messages.length - keep));
    if (!freed || freed < least) return 0;
    this.replace(messages);
    for (const call of calls) {
      if (call.type !== "tool_use" || call.name !== "Read") continue;
      try {
        this.workspace.unsee(this.workspace.resolve((call.input as { path: string }).path));
      } catch {} // it's gone, or can't be read any more
    }
    return freed;
  }

  /** Replaces all but the latest messages with a summary. Returns false if that didn't work. */
  async compact(signal: AbortSignal, currentRequest?: string, focus = ""): Promise<boolean> {
    if (this.messages.length === 0) return true;
    this.ui.info("Summarizing the conversation to free up space...");
    let summary = "";
    try {
      for (let attempt = 1; ; attempt++) {
        try {
          const reply = await this.request([...this.messages, { role: "user", content: focus ? `${SUMMARIZE}\n\nThe user asks that the summary keep this above all: ${focus}` : SUMMARIZE }], signal, false);
          if (reply.stop === "end_turn") summary = textOf(reply.content).trim();
          break;
        } catch (err) {
          if (!(err instanceof TooLongError) || attempt === 3) throw err;
          this.squeeze *= 0.7;
        }
      }
    } catch (err) {
      if (!signal.aborted) throw err;
    }
    if (!summary) {
      this.ui.info("Couldn't summarize; the conversation is unchanged.");
      return false;
    }
    const recent = this.recent();
    this.instructed.clear();
    const content = [...this.introduction(), `[harness] Summary of the conversation so far:\n\n${summary}`];
    // Listed here rather than left to the summary, which can miss some.
    const changed = [...new Set(this.session.changes.map((c) => path.relative(this.workspace.root, c.file)))];
    if (changed.length) content.push(`[harness] Files you have changed: ${changed.slice(-50).join(", ")}`);
    if (recent.length) content.push("[harness] The latest messages follow as they were. Read a file again before you edit it.");
    // In the middle of a request: repeat it word for word, since a summary can lose details.
    if (currentRequest) content.push(`[harness] You are still working on this request. Carry on with what's left:\n\n${clip(currentRequest, 20_000)}`);
    this.replace([{ role: "user", content: content.join("\n\n") }, ...recent]);
    this.workspace.forgetSeen();
    return true;
  }

  private async request(messages: Message[], signal: AbortSignal, show: boolean, model = this.model): Promise<ModelReply> {
    const { effort, maxCostUsd } = this.settings;
    if (model.paid && this.budget.usd >= maxCostUsd) {
      throw new LimitError(`Stopped: this session has used its $${maxCostUsd} budget (maxCostUsd in settings).`);
    }
    const fixed = estimateTokens(this.session.system) + (show ? estimateTokens(this.toolSpecs) : 0);
    const span = this.trace?.start(`chat ${model.name}`, this.span, { "gen_ai.operation.name": "chat", "gen_ai.request.model": model.name });
    const reply = await model.complete({
      system: this.session.system,
      tools: this.toolSpecs,
      messages: fit(messages, (model === this.model ? this.inputLimit : model.inputLimit) - fixed),
      effort,
      useTools: show,
      signal,
      onText: (delta) => {
        if (!show) return;
        this.gotNothing &&= !delta;
        this.ui.text(delta);
      },
      onProgress: (delta) => {
        if (!show) return;
        this.gotNothing &&= !delta;
        this.ui.progress(delta);
      },
    }).catch((err: Error) => {
      span?.end({}, err.name);
      throw err;
    });
    // The server tells the size of the whole conversation, with the reply in it.
    span?.end({ "gen_ai.response.finish_reasons": reply.stop, "gen_ai.usage.total_tokens": reply.tokens, "harness.cost_usd": reply.usd });
    this.budget.usd += reply.usd;
    if (show) this.measured = { tokens: reply.tokens, messages: this.messages.length + 1 }; // + 1 for the reply, added next
    return reply;
  }

  /** Runs the calls in order, except that searches and subagents next to each other run side by side. */
  private async runCalls(calls: ToolUse[], reply: ModelReply, signal: AbortSignal): Promise<{ ok: boolean; output: string }[]> {
    const limit = this.parallelLimit;
    const run = (call: ToolUse, labelled: boolean) => {
      if (reply.stop === "max_tokens") {
        return { ok: false, output: "Not run: the reply hit its length limit, so this input may be cut off. Use smaller steps." };
      }
      const unreadable = reply.unreadable?.get(call.id);
      return unreadable ? { ok: false, output: `Not run: ${unreadable}` } : this.runTool(call, signal, labelled);
    };
    const outcomes: { ok: boolean; output: string }[] = [];
    const record = async (call: ToolUse, labelled: boolean) => {
      const outcome = await run(call, labelled);
      if (calls.length > 1) this.session.append({ type: "did", id: call.id, ...outcome }); // the others may take a while yet
      return outcome;
    };
    while (outcomes.length < calls.length) {
      const rest = calls.slice(outcomes.length);
      const inARow = rest.findIndex((c) => !["Read", "Glob", "Grep", "CodeMap", "CodeSearch", "Agent"].includes(c.name));
      const group = rest.slice(0, Math.max(1, Math.min(limit, inARow < 0 ? rest.length : inARow)));
      outcomes.push(...(await Promise.all(group.map((c) => record(c, group.length > 1)))));
    }
    return outcomes;
  }

  private async runTool(call: ToolUse, signal: AbortSignal, labelled: boolean, under?: ToolCall["agent"]): Promise<{ ok: boolean; output: string }> {
    if (signal.aborted) return { ok: false, output: "Not run: the user interrupted." };
    // A model may call a tool it was only told the name of. That's fine: it's the same tool, with the same checks.
    let tool = this.tools.find((t) => t.name === call.name) ?? this.hidden.get(call.name);
    const unseen = this.hidden.has(call.name);
    if (tool?.name === "UseTool") {
      // The real tool takes over here, so it's checked, shown and logged under its own name.
      const { name, input } = call.input as { name?: string; input?: unknown };
      tool = this.hidden.get(name ?? "");
      if (!tool) return { ok: false, output: `There is no tool named ${name}. Look it up with FindTools.` };
      call = { ...call, name: tool.name, input: input ?? {} };
    }
    if (!tool) return { ok: false, output: `There is no tool named ${call.name}. The tools are ${this.tools.map((t) => t.name).join(", ")}.` };
    let parsed = tool.schema.safeParse(call.input);
    if (!parsed.success) {
      const repaired = tool.schema.safeParse(repairInput(z.toJSONSchema(tool.schema) as object, call.input));
      if (repaired.success) parsed = repaired;
    }
    if (!parsed.success) {
      const how = unseen ? `\nIts input: ${JSON.stringify(toolSpec(tool).inputSchema)}` : "";
      return { ok: false, output: `Invalid input:\n${z.prettifyError(parsed.error)}${how}` };
    }
    const input = parsed.data;

    const clean = JSON.parse(redact(JSON.stringify(input ?? null)));
    const shown: ToolCall = { id: call.id, name: tool.name, preview: redact(tool.preview(input, this.workspace)), parallel: labelled, input: clean, ...(under ? { agent: under } : {}) };
    if (input && typeof input === "object") this.callIds.set(input, call.id);
    this.ui.toolStart(shown);
    const { allowed, reason, by } = await this.authorize(tool, input, signal, call.id, under?.label);
    const span = this.trace?.start(`execute_tool ${tool.name}`, this.span, { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": tool.name, "harness.decided_by": by });
    this.session.audit({
      tool: tool.name, input: clean, mode: this.mode, allowed, reason, by, ...(under ? { via: under.label } : {}),
    });
    let ok = allowed;
    let output: string;
    if (!allowed) {
      output = `Refused: ${reason}`;
    } else {
      try {
        output = clip(redact(await tool.run(input, this.workspace, signal)), this.maxOutput);
        output += await this.newErrors(tool.name, input);
        if (!under) output += this.folderInstructions(tool.name, input);
        const { problem } = await this.hook("postToolUse", { tool: tool.name, input, output });
        if (problem !== null) output += `\n[hook] ${redact(problem)}`;
      } catch (err) {
        ok = false;
        output = redact(`Error: ${(err as Error).message}`);
      }
      const actions = [tool.action(input)].flat();
      // What an error says can come from outside as well.
      if (actions.some(this.fromOutside) || (tool.name === "Skill" && this.skills.get((input as { name: string }).name)?.outside)) this.hearOutsiders(output);
      if (actions.some((a) => a.kind === "bash" && !looksOnly(a.command))) for (let a: Agent | undefined = this; a; a = a.parent) a.tried = a.session.changes.at(-1);
    }
    span?.end({ "harness.output_size": output.length }, allowed ? (ok ? "" : "the tool failed") : "refused");
    this.ui.toolEnd(shown, ok, output);
    return { ok, output };
  }

  /** After an edit: errors in that file, if a language server is already running. */
  private async newErrors(name: string, input: any): Promise<string> {
    if (name !== "Edit" && name !== "Write") return "";
    const file = this.workspace.resolve(input.path);
    if (!this.lsp || !isInside(this.lsp.root, file) || !this.lsp.running(file)) return "";
    const errors = await this.lsp.errors(file, 4000).catch(() => []);
    return errors.length ? `\n[errors now in this file]\n${errors.slice(0, 10).join("\n")}` : "";
  }

  /** The first time the model works in a subfolder: the instructions kept there. */
  private folderInstructions(name: string, input: any): string {
    if (!["Read", "Edit", "Write"].includes(name)) return "";
    const { root } = this.workspace;
    const found = foldersAbove(this.workspace.resolve(input.path), root).filter((f) => !this.instructed.has(f)).flatMap((folder) => {
      this.instructed.add(folder);
      const own = instructionsIn(folder, root, Math.min(20_000, this.maxOutput / 2));
      return own ? [`<project-instructions file="${own.name}">\n${own.text}\n</project-instructions>`] : [];
    });
    return found.length ? `\n\n${found.join("\n")}` : "";
  }

  /** Whether the rules let the model read a file without asking. Keeps the others out of the map and the search. */
  mayRead = (name: string) => decide({ kind: "read", path: name }, this.workspace.root, this.mode, this.rules).action === "allow";

  /** Checks everything a call would do. The strictest decision counts. */
  private decide(actions: Action[]): { action: Action; decision: Decision } {
    const strictness = (d: Decision) => (d.action === "deny" ? 4 : d.action === "allow" ? 0 : d.everyTime ? 3 : d.judge ? 1 : 2);
    return actions
      .map((action) => {
        const decision = within(this.limits, action, decide(action, this.workspace.root, this.mode, this.rules), this.workspace.root);
        return { action, decision: this.settings.outsideGuard && this.heardOutsiders ? guarded(action, decision, this.knows, this.trusts) : decision };
      })
      .sort((a, b) => strictness(b.decision) - strictness(a.decision))[0]!;
  }

  /** The user's requests in this conversation, as the automatic check should see them. */
  private requests(): string[] {
    return this.parent ? this.parent.requests() : this.session.points.map((p) => p.text);
  }

  private async authorize(tool: Tool, input: unknown, signal: AbortSignal, id: string, from?: string) {
    if (this.limits && !mayUse(this.limits, tool.name)) return { allowed: false, reason: `the role "${this.limits.name}" doesn't have this tool`, by: "policy" };
    const { action, decision } = this.decide([tool.action(input)].flat());
    if (decision.action === "deny") return { allowed: false, reason: decision.reason, by: "policy" };

    const { problem: blocked } = await this.hook("preToolUse", { tool: tool.name, input });
    if (blocked !== null) return { allowed: false, reason: blocked, by: "hook" };
    if (decision.action === "allow") return { allowed: true, reason: decision.reason, by: "policy" };

    let { reason } = decision;
    if (this.mode === "auto" && decision.judge) {
      const model = this.settings.autoModel && this.openModel ? this.openModel(this.settings.autoModel) : this.model;
      const verdict = await judge(model, { requests: this.requests(), root: this.workspace.root, tool: tool.name, input }, signal)
        .catch((err) => ({ allow: false, reason: `the automatic check failed: ${(err as Error).message}`, usd: 0 }));
      this.budget.usd += verdict.usd;
      if (verdict.allow) return { allowed: true, reason: `auto mode: ${verdict.reason}`, by: "auto" };
      reason = `${reason}; auto mode wants you to look: ${verdict.reason}`;
    }

    const canAlways = !decision.everyTime && action.kind !== "read";
    const { answer, note } = await this.inTurn(async () => {
      // Another question answered in the meantime may have settled this one.
      const now = this.decide([tool.action(input)].flat()).decision;
      if (now.action === "allow") return { answer: "yes" as const, note: undefined };
      if (now.action === "deny") return { answer: "no" as const, note: now.reason };
      void this.hook("notify", { message: `Waiting for approval: ${tool.name}` });
      return this.ui.ask({ call: id, tool: tool.name, preview: redact(tool.preview(input, this.workspace)), reason, canAlways, ...(from ? { agent: from } : {}) }, signal);
    });
    if (answer === "no") {
      return { allowed: false, reason: note ? `the user said: ${note}` : `needs approval and didn't get it (${decision.reason})`, by: "user" };
    }
    if (answer === "always" && canAlways) {
      if (action.kind === "bash") this.rules.approvedCommands!.push(approvalKey(action.command, action.network));
      else if (action.kind === "web") this.rules.approvedCommands!.push(webApprovalKey(action.url));
      else if (action.kind === "mcp") this.rules.approvedCommands!.push(mcpApprovalKey(action.tool));
      else {
        this.setMode("acceptEdits");
        if (this.parent?.mode === "default") this.parent.setMode("acceptEdits"); // "this session" means beyond the subagent too
      }
    }
    return { allowed: true, reason: `approved by the user (${answer})`, by: "user" };
  }

  /** Attaches files the user names as @path. */
  private async mentionedFiles(prompt: string, signal: AbortSignal): Promise<{ texts: string[]; images: Block[] }> {
    const read = TOOLS.find((t) => t.name === "Read")!;
    const names = [...prompt.matchAll(/(?:^|\s)@([^\s]+)/g)].map((m) => m[1]!.replace(/[.,;:!?)]+$/, ""));
    const texts: string[] = [];
    const images: Block[] = [];
    for (const name of [...new Set(names)].slice(0, 10)) {
      if (!fs.existsSync(path.resolve(this.workspace.root, name))) continue; // just a word with an @
      const { action, reason } = decide({ kind: "read", path: name }, this.workspace.root, this.mode, this.rules);
      try {
        if (action !== "allow") throw new Error(reason);
        const image = imageBlock(this.workspace.load(this.workspace.resolve(name)));
        if (image) {
          if (!this.model.seesImages) throw new Error("this model can't see images");
          images.push(image);
          texts.push(`[Attached image: ${name}]`);
          continue;
        }
        const content = clip(redact(await read.run({ path: name }, this.workspace, signal)), this.maxOutput);
        texts.push(`<file path="${name}">\n${content}\n</file>`);
      } catch (err) {
        this.ui.info(`Didn't attach ${name}: ${(err as Error).message}`);
      }
    }
    return { texts, images };
  }

  /** What the model should know before the first request, and again after a summary. */
  private introduction(): string[] {
    const parts: string[] = [];
    try {
      const mine = fs.readFileSync(path.join(this.stateDir, "AGENTS.md"), "utf8");
      parts.push(`<user-instructions>\n${clip(redact(mine), Math.min(40_000, this.maxOutput))}\n</user-instructions>`);
    } catch {} // the user has none
    parts.push(...this.projectInstructions());
    if (this.style) parts.push(`<output-style name="${this.style.name}">\nThe user wants your answers written like this:\n${this.style.text}\n</output-style>`);
    if (this.role) parts.push(this.describeRole(this.role));
    const notes = this.memory.notes().map((n, i) => `${i + 1}. ${n}`);
    const topics = this.memory.topics().map((t) => `${t.name} (${t.notes})`);
    if (topics.length) notes.push(`More under these topics, to open with Remember: ${topics.join(", ")}`);
    if (notes.length) parts.push(`<memory>\nNotes saved in earlier conversations:\n${notes.join("\n")}\n</memory>`);
    const skills = [...this.skills.values()].filter((s) => !s.manualOnly);
    if (skills.length) parts.push(`<skills>\n${skills.map((s) => `- ${s.name}: ${s.description}`).join("\n")}\n</skills>`);
    return parts;
  }

  private projectInstructions(): string[] {
    const { root } = this.workspace;
    const own = instructionsIn(root, root, Math.min(40_000, this.maxOutput));
    return own ? [`<project-instructions file="${own.name}">\n${own.text}\n</project-instructions>`] : [];
  }

  private add(...messages: Message[]) {
    this.session.append({ type: "add", messages });
  }

  private replace(messages: Message[]) {
    this.session.append({ type: "replace", messages });
    this.measured = { tokens: 0, messages: 0 };
  }
}

export class LimitError extends Error {}
