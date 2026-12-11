// What most tests need: a throwaway project, a scripted model, and an agent connected to both.
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach } from "node:test";
import Anthropic from "@anthropic-ai/sdk";
import { Agent } from "../src/agent/agent.ts";
import { systemPrompt } from "../src/agent/prompts.ts";
import { Session } from "../src/agent/session.ts";
import type { Answer, Approval, Todo, UI } from "../src/agent/types.ts";
import { type ClaudeModel, loadSettings, type Settings } from "../src/config/settings.ts";
import { loadAgentKinds, loadSkills } from "../src/extensions/skills.ts";
import { Claude } from "../src/models/claude.ts";
import { webAccess } from "../src/safety/permissions.ts";
import { HOME } from "../src/safety/paths.ts";
import { sandboxAvailable } from "../src/safety/sandbox.ts";
import type { Tool } from "../src/tools/tool.ts";
import { mockApi, type Reply } from "./mock-api.ts";

export const skip = sandboxAvailable() ? false : "needs macOS Seatbelt";
export let base: string, root: string, state: string;
export const cleanups: (() => void)[] = [];

beforeEach(() => {
  base = fs.mkdtempSync(path.join(HOME, ".harness-test-"));
  root = path.join(base, "project");
  state = path.join(base, "state");
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, "a.txt"), "one\ntwo\n");
});
afterEach(() => {
  cleanups.splice(0).forEach((f) => f());
  fs.rmSync(base, { recursive: true, force: true });
});

export async function setup(script: (Reply | ((body: any) => Reply))[], opts: { answer?: Answer; settings?: Partial<Settings>; resume?: boolean; mcpTools?: Tool[]; choose?: string; extra?: Partial<ConstructorParameters<typeof Agent>[0]> } = {}) {
  const api = await mockApi(script);
  cleanups.push(api.close);
  const log = { text: "", info: [] as string[], asked: [] as Approval[], todos: [] as Todo[], chosen: [] as { question: string; detail?: string; options: string[] }[] };
  const ui: UI = {
    text: (d) => void (log.text += d),
    progress: () => {},
    todos: (items) => void (log.todos = items),
    info: (m) => void log.info.push(m),
    toolStart: () => {},
    toolEnd: () => {},
    choose: async (q) => (log.chosen.push(q), opts.choose ?? null),
    ask: async (q) => (log.asked.push(q), opts.answer ?? { answer: "no" }),
  };
  const session = opts.resume ? Session.latest(root, state)! : Session.create(root, systemPrompt(root), state);
  const settings = { ...loadSettings(root, state), ...opts.settings };
  const client = new Anthropic({ apiKey: "test", baseURL: api.url, maxRetries: 0 });
  const agent = new Agent({
    model: new Claude(settings.model as ClaudeModel, webAccess(settings.web, settings.permissions), client), settings, session, ui, root,
    stateDir: state, skills: loadSkills(root, state), agentKinds: loadAgentKinds(root, state), mcpTools: opts.mcpTools ?? [], ...opts.extra,
  });
  return { agent, api, log, session, send: (p: string) => agent.send(p, new AbortController().signal) };
}
export const hooks = (given: Partial<Record<keyof Settings["hooks"], string[]>>): Partial<Settings> => ({
  hooks: { ...loadSettings(root, state).hooks, ...Object.fromEntries(Object.entries(given).map(([e, list]) => [e, list.map((command) => ({ command }))])) },
});
export const read = (name: string) => fs.readFileSync(path.join(root, name), "utf8");
export const lastResult = (body: any) => body.messages.at(-1).content[0];
export const use = (name: string, input: unknown): Reply => ({ tools: [{ name, input }] });
