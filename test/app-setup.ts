// An interactive session with scripted input instead of a terminal.
import Anthropic from "@anthropic-ai/sdk";
import { systemPrompt } from "../src/agent/prompts.ts";
import { Session } from "../src/agent/session.ts";
import { App } from "../src/app/app.ts";
import { type ClaudeModel, loadSettings } from "../src/config/settings.ts";
import { connectMcp } from "../src/extensions/mcp.ts";
import { webAccess } from "../src/safety/permissions.ts";
import { Extensions } from "../src/extensions/custom.ts";
import { loadWorkflows } from "../src/extensions/workflows.ts";
import { loadAgentKinds, loadSkills, loadStyles } from "../src/extensions/skills.ts";
import { Claude } from "../src/models/claude.ts";
import { LanguageServers } from "../src/tools/code/lsp.ts";
import { Theme } from "../src/ui/theme.ts";
import { mockApi, type Reply } from "./mock-api.ts";
import { cleanups, root, state } from "./setup.ts";

export interface AppParts {
  /** Called before the session starts. */
  setup(app: App): void;
  /** Called just before the interface is told the agent is done, with how often that has happened. */
  onDone(app: App, times: number): unknown;
  /** Called when the agent starts, with a way to type. */
  during(typed: (text: string) => void): void;
}

export async function makeApp(lines: string[], script: (Reply | ((body: any) => Reply))[], more: Partial<AppParts>) {
  const api = await mockApi(script);
  cleanups.push(api.close);
  const settings = loadSettings(root, state);
  const session = Session.create(root, systemPrompt(root), state);
  const printed: string[] = [];
  const queue = [...lines];
  const client = new Anthropic({ apiKey: "test", baseURL: api.url, maxRetries: 0 });
  const extensions = new Extensions(state);
  await extensions.load();
  cleanups.push(() => extensions.close());
  const app: App = new App({
    root, stateDir: state, settings, session, model: new Claude(settings.model as ClaudeModel, webAccess(settings.web, settings.permissions), client),
    skills: loadSkills(root, state), agentKinds: loadAgentKinds(root, state),
    styles: loadStyles(state), workflows: loadWorkflows(root, state), extensions, mcp: await connectMcp({}, () => {}), lsp: new LanguageServers(root, {}),
    makeFrontend: () => ({
      theme: new Theme("plain"),
      ui: {
        text() {}, progress() {}, todos() {}, toolStart() {}, toolEnd() {}, info: (m) => void printed.push(m),
        choose: async () => null, ask: async () => ({ answer: "no" }),
      },
      print: (text) => void printed.push(text), result: (text) => void printed.push(text), welcome() {},
      read: async () => queue.shift() ?? null,
      pick: async () => null,
      busy: (work) => void (work && more.during?.(work.typed)),
      refresh() {}, close() {}, toggleVim: () => true,
    }),
  });
  if (more.onDone) {
    const { agent } = app;
    const send = agent.send.bind(agent);
    let times = 0;
    agent.send = async (...args) => {
      const answer = await send(...args);
      more.onDone!(app, ++times);
      return answer;
    };
  }
  more.setup?.(app);
  await app.loop();
  return { app, api, session, out: () => printed.join("\n") };
}
