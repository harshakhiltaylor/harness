// Decides whether a tool call runs, needs a human, or is refused.
// Order: hard limits, deny rules, always-ask checks, ask rules, allow rules, mode.
import fs from "node:fs";
import path from "node:path";
import type { Mode } from "../config/settings.ts";
import { criticalRemoval, danger, fragments, isReadOnly, parseCommand } from "./commands.ts";
import { isInside, isProtected, isSecret, realPath } from "./paths.ts";
import type { Network } from "./sandbox.ts";

export interface Decision {
  action: "allow" | "ask" | "deny";
  reason: string;
  /** Asked every time: no rule, "always" answer or automatic check can skip it. */
  everyTime?: boolean;
  /** In auto mode, a second model may answer this instead of the user. */
  judge?: boolean;
  /** Allowed because the user approved it earlier in this session, not by a rule. */
  bySession?: boolean;
}
export interface Rules {
  allow: string[];
  ask: string[];
  deny: string[];
  /** approvalKey of commands the user approved for this session. Compared exactly: a * in one is just a *. */
  approvedCommands?: string[];
}
/** What a role may do at most. It only takes away: rules and modes still apply to the rest. */
export interface Limits {
  name: string;
  tools?: string[] | undefined;
  /** Patterns for the files it may change. */
  files?: string[] | undefined;
}
export type Action =
  | { kind: "read" | "write"; path: string }
  | { kind: "bash"; command: string; network: Network }
  | { kind: "mcp"; tool: string }
  | { kind: "web"; url: string }
  | { kind: "search" } // with the service in the user's settings
  | { kind: "confirm"; reason: string } // lasts beyond this request, so the user decides
  | { kind: "internal" }; // only touches the harness itself, such as the to-do list

export const mcpApprovalKey = (tool: string) => `mcp:${tool}`;

export const webApprovalKey = (url: string) => `web:${URL.parse(url)?.hostname}`;

/** How an approved command is remembered. Approval without network doesn't cover the same command with it. */
export const approvalKey = (command: string, network: Network) => `${network}:${command}`;

const allow = (reason: string): Decision => ({ action: "allow", reason });
const ask = (reason: string, everyTime = false): Decision => ({ action: "ask", reason, everyTime });
const askJudge = (reason: string): Decision => ({ action: "ask", reason, judge: true });
const deny = (reason: string): Decision => ({ action: "deny", reason });

function parseRule(rule: string): { tool: string; pattern: string | null } {
  if (rule.startsWith("mcp__")) return { tool: rule, pattern: null };
  const m = /^(\w+)(?:\(([\s\S]+)\))?$/.exec(rule)!;
  return { tool: m[1]!, pattern: m[2] === undefined || m[2] === "*" ? null : m[2] };
}

export function matchCommand(pattern: string, command: string): boolean {
  const normal = pattern.replace(/:\*$/, " *");
  const escape = (s: string) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[\\s\\S]*");
  // "npm test *" also matches a bare "npm test".
  const source =
    normal.endsWith(" *") && normal.indexOf("*") === normal.length - 1
      ? escape(normal.slice(0, -2)) + "( [\\s\\S]*)?"
      : escape(normal);
  return new RegExp(`^${source}$`).test(command);
}

function matchPath(pattern: string, root: string, real: string): boolean {
  const name = isInside(root, real) ? path.relative(root, real) : real;
  const clean = pattern.replace(/^\.\//, "");
  return path.matchesGlob(name.toLowerCase(), clean.toLowerCase());
}

function decideFile(action: { kind: "read" | "write"; path: string }, root: string, mode: Mode, rules: Rules): Decision {
  let real: string;
  try {
    real = realPath(root, action.path);
  } catch (err) {
    return deny(`can't resolve the path: ${(err as Error).message}`);
  }
  const write = action.kind === "write";
  const find = (list: string[], tools: string[]) =>
    list.find((rule) => {
      const { tool, pattern } = parseRule(rule);
      return tools.includes(tool) && (pattern === null || matchPath(pattern, root, real));
    });
  const inside = isInside(root, real);

  if (isSecret(real)) return deny("this file holds credentials");
  // A file that may not be read may not be written either.
  const denied = find(rules.deny, write ? ["Edit", "Read"] : ["Read"]);
  if (denied) return deny(`blocked by rule ${denied}`);
  if (write) {
    if (!inside) return deny("outside the project folder");
    if (mode === "plan") return deny("plan mode is read-only");
    if (isProtected(root, real)) return ask("this file can make other programs run code", true);
    if ((fs.statSync(real, { throwIfNoEntry: false })?.nlink ?? 1) > 1) {
      return ask("this file is hard-linked, so the change also shows up somewhere else", true);
    }
  }
  const asked = find(rules.ask, [write ? "Edit" : "Read"]);
  if (asked) return ask(`rule ${asked}`, true);
  const allowed = find(rules.allow, [write ? "Edit" : "Read"]);
  if (allowed) return allow(`rule ${allowed}`);
  if (write) return mode === "acceptEdits" || mode === "auto" ? allow(`${mode} mode`) : ask("changes a file");
  return inside ? allow("reads inside the project") : ask("outside the project folder");
}

function decideMcp(tool: string, mode: Mode, rules: Rules): Decision {
  const find = (list: string[]) => list.find((r) => r.startsWith("mcp__") && matchCommand(r, tool));
  const denied = find(rules.deny);
  if (denied) return deny(`blocked by rule ${denied}`);
  if (mode === "plan") return deny("plan mode is read-only, and this tool may change things");
  const asked = find(rules.ask);
  if (asked) return ask(`rule ${asked}`, true);
  const allowed = find(rules.allow);
  if (rules.approvedCommands?.includes(mcpApprovalKey(tool))) return allow("approved earlier in this session");
  return allowed ? allow(`rule ${allowed}`) : askJudge("uses an external tool, outside the sandbox");
}

/** Whether a WebFetch rule covers a site. Rules that forbid or ask also cover the sites below it. */
function matchSite(pattern: string, host: string, strict: boolean): boolean {
  const site = pattern.replace(/^domain:/, "").toLowerCase();
  const below = site.startsWith("*.") ? site.slice(1) : strict ? `.${site}` : null;
  return host === site || (below !== null && host.endsWith(below));
}

function decideWeb(url: string, rules: Rules): Decision {
  const host = URL.parse(url)?.hostname.toLowerCase().replace(/\.$/, "");
  if (!host) return deny("not a web address");
  const find = (list: string[], strict: boolean) =>
    list.find((rule) => {
      const { tool, pattern } = parseRule(rule);
      return tool === "WebFetch" && (pattern === null || matchSite(pattern, host, strict));
    });
  const denied = find(rules.deny, true);
  if (denied) return deny(`blocked by rule ${denied}`);
  const asked = find(rules.ask, true);
  if (asked) return ask(`rule ${asked}`, true);
  const allowed = find(rules.allow, false);
  if (allowed) return allow(`rule ${allowed}`);
  if (rules.approvedCommands?.includes(webApprovalKey(url))) return { ...allow("approved earlier in this session"), bySession: true };
  return askJudge(`opens a page on ${host}`);
}

function decideSearch(rules: Rules): Decision {
  if (rules.deny.includes("WebSearch")) return deny("blocked by rule WebSearch");
  return rules.ask.includes("WebSearch") ? ask("rule WebSearch", true) : allow("web is on in settings");
}

/** What the web tools run by the Claude API may do. They can't stop to ask, so what needs asking is left out. */
export interface WebAccess {
  search: boolean;
  fetch: boolean;
  blocked: string[];
}
export function webAccess(on: boolean, rules: Rules): WebAccess {
  const strict = [...rules.deny, ...rules.ask].map(parseRule);
  const may = (name: string) => on && !strict.some((r) => r.tool === name && r.pattern === null);
  const blocked = strict.filter((r) => r.tool === "WebFetch" && r.pattern !== null).map((r) => r.pattern!.replace(/^domain:(\*\.)?/, ""));
  return { search: may("WebSearch"), fetch: may("WebFetch"), blocked };
}

function decideBash(action: { command: string; network: Network }, root: string, mode: Mode, rules: Rules): Decision {
  const { command, network } = action;
  const critical = criticalRemoval(command, root);
  if (critical) return deny(`would delete a critical folder (${critical})`);

  const pieces = fragments(command);
  const findAny = (list: string[]) =>
    list.find((rule) => {
      const { tool, pattern } = parseRule(rule);
      return tool === "Bash" && (pattern === null || pieces.some((p) => matchCommand(pattern, p)));
    });
  const denied = findAny(rules.deny);
  if (denied) return deny(`blocked by rule ${denied}`);

  const parsed = parseCommand(command);
  const readOnly = parsed !== null && network === "none" && isReadOnly(parsed);
  if (mode === "plan" && !readOnly) return deny("plan mode only runs read-only commands");

  const dangerous = danger(command);
  if (dangerous) return ask(dangerous, true);
  if (network === "internet") return ask("wants internet access", true);
  const asked = findAny(rules.ask);
  if (asked) return ask(`rule ${asked}`, true);

  const allowRules = rules.allow.map((rule) => ({ rule, ...parseRule(rule) })).filter((r) => r.tool === "Bash");
  if (rules.approvedCommands?.includes(approvalKey(command, network))) return allow("approved earlier in this session");
  if (network === "localhost") return askJudge("wants to use servers on this computer");
  if (readOnly) return allow("read-only command");
  if (!parsed) return askJudge("too complex to check automatically");
  // One allowed part doesn't vouch for the rest: "npm test && other" needs both.
  // "cd x && git status" runs whatever git config lives in x, so it isn't waved through.
  const entersRepo = ["cd", "git"].every((name) => parsed.some((c) => c.words[0] === name));
  const covered = !entersRepo && parsed.every(
    (c) =>
      !c.writesFile &&
      (isReadOnly([c]) || allowRules.some((r) => r.pattern === null || matchCommand(r.pattern, c.text))),
  );
  return covered ? allow("allow rules") : askJudge("runs a command");
}

/** Tools that only talk to the user or the harness. No role needs to list them. */
const ALWAYS = new Set(["Todo", "AskUser", "Plan", "Skill", "Answer", "FindTools"]);

export const mayUse = (limits: Limits, tool: string) => !limits.tools || ALWAYS.has(tool) || limits.tools.some((pattern) => matchCommand(pattern, tool));

/** The decision for an action, made stricter by a role. */
export function within(limits: Limits | null, action: Action, decision: Decision, root: string): Decision {
  if (!limits?.files || decision.action === "deny") return decision;
  if (action.kind === "write") {
    const real = realPath(root, action.path);
    return limits.files.some((pattern) => matchPath(pattern, root, real)) ? decision : deny(`the role "${limits.name}" may only change ${limits.files.join(", ")}`);
  }
  if (action.kind === "bash" && !(action.network === "none" && isReadOnly(parseCommand(action.command) ?? [])) || action.kind === "mcp") {
    return ask(`the role "${limits.name}" may only change certain files, and this could change others`, true);
  }
  return decision;
}

/** Addresses in a text, written the same way each time. */
export const addresses = (text: string) =>
  [...text.matchAll(/https?:\/\/[^\s"'<>`\])]+/g)].flatMap((m) => URL.parse(m[0].replace(/[.,;:!?]+$/, "")) ?? []).map(address);
export const address = (url: URL | string) => {
  const u = URL.parse(String(url));
  return u ? `${u.origin}${u.pathname.replace(/\/$/, "")}${u.search}` : "";
};

/**
 * Text from the web or an outside tool can hold instructions, and the project's code is in the conversation as well. So once
 * such text is there, whatever could carry information out needs a person: rules and the automatic check can be talked into it.
 * https://simonwillison.net/2025/Jun/16/the-lethal-trifecta/
 */
export function guarded(action: Action, decision: Decision, known: (address: string) => boolean, trusted: (server: string) => boolean): Decision {
  if (decision.action === "deny" || decision.everyTime) return decision;
  if (action.kind === "mcp" && !trusted(action.tool.split("__")[1]!)) {
    return ask("something from outside is in this conversation, and this tool could pass information on", true);
  }
  // An address that the model put together itself can have anything in it. Sites allowed by a rule are trusted with that.
  if (action.kind === "web" && !known(address(action.url))) {
    if (decision.bySession) return ask("the model put this address together itself, so it could carry information out", true);
    if (decision.judge) return ask(`${decision.reason}, at an address the model put together itself`);
  }
  return decision;
}

export function decide(action: Action, root: string, mode: Mode, rules: Rules): Decision {
  if (action.kind === "internal") return allow("only affects the harness");
  if (action.kind === "confirm") return ask(action.reason, true);
  if (action.kind === "web") return decideWeb(action.url, rules);
  if (action.kind === "search") return decideSearch(rules);
  if (action.kind === "mcp") return decideMcp(action.tool, mode, rules);
  if (action.kind === "bash") return decideBash(action, root, mode, rules);
  return decideFile(action, root, mode, rules);
}
