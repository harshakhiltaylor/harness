// Commands that show what there is and what is going on.
import fs from "node:fs";
import path from "node:path";
import { describeTask, parseInterval } from "../agent/schedule.ts";
import type { App } from "../app/app.ts";
import type { Mode } from "../config/settings.ts";
import { OwnSkills } from "../extensions/own-skills.ts";
import { installedPlugins } from "../extensions/plugins.ts";
import { sandboxAvailable } from "../safety/sandbox.ts";
import { diagnose } from "../app/doctor.ts";
import type { Command } from "./command.ts";

function skillsCommand(app: App, args: string) {
  const own = new OwnSkills(app.parts.stateDir);
  const restore = /^restore\s+(\S+)$/.exec(args);
  if (restore) {
    const skill = own.restore(restore[1]!);
    app.parts.skills.set(skill.name, skill);
    return app.print(`Brought back /${skill.name}. Later conversations see it again.`);
  }
  if (args) throw new Error("Use /skills, or /skills restore <name>.");
  const put = own.archived();
  app.list([
    ...[...app.parts.skills.values()].map((s) => `/${s.name}  ${s.madeByAgent ? "(made by the agent) " : ""}${s.description.slice(0, 100)}`),
    ...(put.length ? [`Put away: ${put.join(", ")}. /skills restore <name> brings one back.`] : []),
  ], `No skills. Add one at ${app.parts.stateDir}/skills/<name>/SKILL.md`);
}

export const statusCommands = (app: App): Record<string, Command> => ({
  help: { about: "show this list", run: () => help(app) },
  cost: { about: "show what this session has cost so far", run: () => app.print(`$${app.budget.usd.toFixed(4)} of $${app.parts.settings.maxCostUsd}${app.parts.model.paid ? "" : " (local models are free)"}`) },
  loop: { args: "<5m|2h> <prompt>", about: "repeat a prompt while the harness is open; /loop stop ends it", run: (a) => loopCommand(app, a) },
  jobs: { about: "list background commands and scheduled prompts", run: () => app.list([...app.agent.workspace.jobs.list(), ...app.schedule.list().map((t) => `scheduled ${describeTask(t)}`)], "Nothing in the background.") },
  tasks: { about: "same as /jobs", run: () => app.commandTable.jobs!.run("") },
  doctor: { about: "check that everything the harness needs works", run: () => app.run(async (signal) => app.print((await diagnose(app, signal)).join("\n"))) },
  tools: { about: "list the model's tools", run: () => app.list(app.agent.toolNames(), "None.") },
  skills: { args: "[restore <name>]", about: "list skills, or bring back one the agent made that was put away", run: (a) => skillsCommand(app, a) },
  workflows: {
    about: "list workflows, which start with their name",
    run: () => app.list(app.agent.workflowNames().map((w) => `/${w.name}  ${w.about}`), `No workflows. Add one at ${app.parts.stateDir}/workflows/<name>.js`),
  },
  extensions: {
    args: "[add <file>]", about: "list your extensions, or add one after looking at it",
    run: (a) => extensionsCommand(app, a),
  },
  reload: {
    about: "read skills, agent types, styles, workflows and extensions again",
    run: async () => {
      await app.reload();
      app.list(app.parts.extensions?.status ?? [], "Reloaded.");
    },
  },
  agents: { about: "list the kinds of subagent", run: () => app.list([...app.parts.agentKinds.values()].map((k) => `${k.name}  ${k.description.slice(0, 100)}`), "None.") },
  mcp: { about: "show MCP servers", run: () => app.list(app.parts.mcp.status, "No MCP servers in your settings.") },
  log: { about: "show where the conversation and audit log are saved", run: () => app.print(`${app.parts.session.file}\n${app.parts.session.auditFile}`) },
  exit: { about: "quit", run: () => {} },
  status: {
    about: "show the model, mode, folder and what's connected",
    run: () => {
      const s = app.status();
      app.print([
        `Model    ${s.model}`, `Mode     ${s.mode}`, `Folder   ${app.parts.root}${s.branch ? ` (${s.branch})` : ""}`,
        `Context  ${s.contextTokens.toLocaleString("en-US")} of ${s.contextLimit.toLocaleString("en-US")} tokens`, `Cost     $${s.costUsd.toFixed(4)}`,
        `MCP      ${app.parts.mcp.status.length || "no"} servers`, `Sandbox  ${sandboxAvailable() ? "on" : "not available, so commands are off"}`,
      ].join("\n"));
    },
  },
  hooks: {
    about: "show the commands that run at set moments",
    run: () => app.list(
      Object.entries(app.parts.settings.hooks).flatMap(([event, hooks]) => hooks.map((h) => `${event}${h.tools ? ` (${h.tools})` : ""}  ${h.command}`)),
      "No hooks in your settings.",
    ),
  },
  plugins: {
    about: "show installed plugins",
    run: () => app.list(installedPlugins(app.parts.stateDir).map((p) => `${p.manifest.name}  ${p.manifest.description}`), "No plugins. Install one with: harness plugin install <source>"),
  },
});

function help(app: App) {
  const entries = Object.entries(app.commandTable).map(([name, c]) => [`/${name}${c.args ? ` ${c.args}` : ""}`, c.about] as const);
  const others = [
    ["!command", "run a command yourself; the agent sees the output"], ["@path", "attach a file or image to your request"],
    ["Esc or Ctrl+C", "interrupt the agent"], ["Alt+Enter", "start a new line"], ["Ctrl+R", "search earlier prompts"],
    ["Ctrl+G", "write in your editor"], ["Ctrl+O", "show the whole conversation with all output"], ["Esc Esc", "go back to an earlier request"],
  ] as const;
  app.print([...entries, ...others].map(([name, about]) => (name.length > 22 ? `${name}\n${" ".repeat(24)}${about}` : `${name.padEnd(24)}${about}`)).join("\n"));
}

async function extensionsCommand(app: App, argument: string) {
  const { extensions, root } = app.parts;
  if (!extensions) throw new Error("Extensions are off.");
  const [word, ...rest] = argument.split(/\s+/);
  if (!word) return app.list(extensions.status, `No extensions. Add one at ${extensions.folder}/<name>.ts`);
  const name = rest.join(" ");
  if (word !== "add" || !/^[\w][\w-]{0,40}\.[jt]s$/.test(path.basename(name))) throw new Error("Use /extensions add <file.ts>");
  const code = fs.readFileSync(path.resolve(root, name), "utf8");
  app.print(code);
  const target = path.join(extensions.folder, path.basename(name));
  const question = `${fs.existsSync(target) ? "Replace" : "Add"} the extension ${path.basename(name)}? It runs in the sandbox, and its tool calls are checked like the model's.`;
  if ((await app.front.pick(question, ["Add it", "Cancel"])) !== 0) return app.print("Not added.");
  fs.mkdirSync(extensions.folder, { recursive: true, mode: 0o700 });
  fs.writeFileSync(target, code, { mode: 0o600 }); // what was shown, even if the file changed since
  await app.reload();
  app.list(extensions.status, "Added.");
}

function loopCommand(app: App, argument: string) {
  if (argument === "stop") {
    app.schedule.clear();
    return app.print("Nothing is scheduled any more.");
  }
  const [when = "", ...words] = argument.split(/\s+/);
  const minutes = parseInterval(when);
  if (minutes === null || !words.length) throw new Error("Use /loop 5m <prompt>, or /loop stop.");
  app.schedule.add(words.join(" "), minutes, true, true);
  app.print(`Every ${minutes} minutes while the harness is open. /loop stop ends it.`);
}
