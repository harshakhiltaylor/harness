// Puts the parts of a session together, for whichever interface it's going to have.
import { systemPrompt } from "../agent/prompts.ts";
import { Session } from "../agent/session.ts";
import { type Settings, STATE_DIR } from "../config/settings.ts";
import { Extensions } from "../extensions/custom.ts";
import { connectMcp } from "../extensions/mcp.ts";
import { loadAgentKinds, loadStyles } from "../extensions/skills.ts";
import { loadWorkflows } from "../extensions/workflows.ts";
import { openModel } from "../models/open.ts";
import { LanguageServers } from "../tools/code/lsp.ts";
import type { Tool } from "../tools/tool.ts";
import type { Frontend, Host } from "../ui/frontend.ts";
import { allSkills, App } from "./app.ts";

export async function openApp(root: string, settings: Settings, opts: { session?: Session | null; extraTools?: Tool[]; makeFrontend(host: Host): Frontend }): Promise<{ app: App; problems: string[] }> {
  const model = openModel(settings.model, settings);
  const problems: string[] = [];
  const styles = loadStyles();
  if (settings.outputStyle !== "default" && !styles.has(settings.outputStyle)) problems.push(`There is no output style "${settings.outputStyle}".`);
  const mcp = await connectMcp(settings.mcpServers, (message) => problems.push(message));
  const extensions = new Extensions();
  await extensions.load();
  problems.push(...extensions.status.filter((s) => / {2}failed: /.test(s)).map((s) => `Extension ${s}`));
  const app = new App({
    root, stateDir: STATE_DIR, settings, model, mcp, styles, extensions,
    session: opts.session ?? Session.create(root, systemPrompt(root)),
    skills: allSkills(root, STATE_DIR, mcp),
    agentKinds: loadAgentKinds(root),
    workflows: loadWorkflows(root),
    extraTools: opts.extraTools ?? [],
    lsp: new LanguageServers(root, settings.lsp),
    makeFrontend: opts.makeFrontend,
  });
  return { app, problems };
}
