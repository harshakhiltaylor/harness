// Commands that set the agent to work in ways other than a plain request.
import { runChecks } from "../agent/checks.ts";
import { uncommitted } from "../agent/commit.ts";
import { systemPrompt } from "../agent/prompts.ts";
import { type Attempt, describeAttempt, race, ranked } from "../agent/race.ts";
import { Session } from "../agent/session.ts";
import { branchChanges, deleteBranch } from "../agent/worktree.ts";
import type { App } from "../app/app.ts";
import { type Checks, checksFor, saveSetting } from "../config/settings.ts";
import { loadRoles } from "../extensions/skills.ts";
import { openModel } from "../models/open.ts";
import { printable } from "../safety/text.ts";
import type { Command } from "./command.ts";

const KINDS = ["format", "lint", "test"] as const;

export const workCommands = (app: App): Record<string, Command> => ({
  goal: {
    args: "<goal> [until `command`]", about: "keep working until a goal is reached, or a command succeeds",
    run: async (a) => {
      const { goal, command } = readGoal(a);
      await app.run((signal) => app.agent.pursue(goal, command, signal));
    },
  },
  race: { args: "[2-4 | model,model] <task>", about: "have several models or attempts do a task in separate copies, and choose one", run: (a) => runRace(app, a) },
  consult: {
    args: "[model] <question>", about: "ask another model for a second opinion",
    run: async (a) => {
      const [first = "", ...rest] = a.split(/\s+/);
      const named = isModel(app, first);
      const model = named ? first : app.parts.settings.advisor;
      const question = named ? a.slice(first.length).trim() : a;
      if (!model) throw new Error("Use /consult <model> <question>, or name a model with /config advisor <model>.");
      if (!question) throw new Error("What should it look at? Use /consult <question>.");
      await app.run(async (signal) => {
        const answer = await app.agent.consult(question, model, signal);
        app.say(`${answer.replace(/\n\n\[harness\] This was subagent \d+\.$/, "")}\n`);
        app.agent.note(`The user asked ${model} for a second opinion: ${question}\nIts answer:\n${answer}`);
      });
    },
  },
  handoff: {
    args: "<goal>", about: "go on in a new conversation that knows only what the goal needs",
    run: async (a) => {
      if (!a) throw new Error("Use /handoff <what to do next>.");
      if (!app.agent.points().length) throw new Error("There is nothing to hand over yet. Just ask.");
      let notes = "";
      if (!(await app.run(async (signal) => void (notes = await app.agent.handoff(a, signal))))) return;
      if (!notes) return app.print("It wrote nothing, so you're still in the same conversation.");
      app.print(notes);
      if ((await app.front.pick("Go on in a new conversation with these notes? /resume has this one.", ["Yes", "No, stay here"])) !== 0) return;
      app.agent = app.start(Session.create(app.parts.root, systemPrompt(app.parts.root), app.parts.stateDir), app.agent.mode);
      app.agent.note(`Notes from the conversation before this one. Check them against the files before you rely on them.\n${notes}`);
      await app.run((signal) => app.agent.send(a, signal));
    },
  },
  role: {
    args: "[name | none]", about: "limit the agent to certain tools or files, such as only documentation",
    run: async (a) => {
      const roles = [...loadRoles(app.parts.root, app.parts.stateDir).values()];
      const names = ["none", ...roles.map((r) => r.name)];
      const about = ["none  everything the mode allows", ...roles.map((r) => `${r.name}  ${r.description}${r.trusted ? "" : "  (from this project)"}`)];
      const at = a ? names.indexOf(a) : await app.front.pick(`Which role? Now ${app.agent.roleName || "none"}`, about);
      if (at === null) return;
      if (at < 0) throw new Error(`There is no role "${a}". Add one at ${app.parts.stateDir}/roles/${a}.md`);
      app.role = roles[at - 1] ?? null;
      app.agent.setRole(app.role);
      app.print(`Role: ${app.role?.name ?? "none"}`);
    },
  },
  map: { args: "[what matters]", about: "show an overview of the code, as the model sees it", run: async (a) => app.print(await app.agent.codeMap(a)) },
  checks: { args: "[run | <format|lint|test> <command> | unset <format|lint|test>]", about: "set the commands that check the agent's work in this project", run: (a) => checks(app, a) },
  watch: {
    args: "[on|off]", about: "act on comments that end in AI! or AI? when you save them in your editor",
    run: (a) => {
      if (a && a !== "on" && a !== "off") throw new Error("Use /watch on or /watch off.");
      app.watch(a ? a === "on" : !app.watching);
      app.print(app.watching ? "Watching. Save a comment that ends in AI! to have it done, or in AI? to get an answer." : "Not watching.");
    },
  },
  redo: { about: "do again what /undo took back", run: () => app.list(app.agent.redo(), "Nothing to redo.") },
});

/** "make the parser pass until `npm test`" names a goal and the command that tells whether it's reached. */
export function readGoal(text: string): { goal: string; command: string | null } {
  const m = /^([\s\S]*?)\s*\buntil\s+`([^`]+)`\s*$/.exec(text);
  const goal = (m ? m[1]! : text).trim();
  const command = m?.[2]?.trim() || null;
  if (!goal && !command) throw new Error("Use /goal <what to reach>, and add: until `command` if a command can tell.");
  return { goal: goal || `Make this command succeed: ${command}`, command };
}

function isModel(app: App, name: string): boolean {
  if (!name.includes("/") && !name.startsWith("claude-")) return false;
  try {
    openModel(name, app.parts.settings);
    return true;
  } catch {
    return false; // a path, say
  }
}

function contestants(app: App, first: string): string[] | null {
  const { name } = app.parts.model;
  if (/^[2-4]$/.test(first)) return Array.from({ length: Number(first) }, () => name);
  const names = first.split(",");
  if (names.length < 2 || !names.some((n) => isModel(app, n))) return null;
  const wrong = names.find((n) => !isModel(app, n));
  if (wrong !== undefined) throw new Error(`There is no model "${wrong}". /model lists them.`);
  if (names.length > 4) throw new Error("At most four can take part.");
  return names;
}

async function runRace(app: App, a: string) {
  const [first = ""] = a.split(/\s+/);
  const named = contestants(app, first);
  const task = (named ? a.slice(first.length) : a).trim();
  const models = named ?? [app.parts.model.name, app.parts.model.name];
  if (!task) throw new Error("Use /race <task>, /race 3 <task>, or /race model,model <task>.");
  if (app.agent.mode === "plan") throw new Error("Plan mode changes nothing. Use /mode first.");
  const { root } = app.parts;
  const open = await uncommitted(root);
  if (!open) throw new Error("A race needs a git repository with at least one commit.");
  if (open.size && (await app.front.pick(`${open.size} file${open.size > 1 ? "s have" : " has"} changes that aren't committed. The attempts start from the last commit, so they won't see them. Go on?`, ["Go on", "Cancel"])) !== 0) return;

  let attempts: Attempt[] = [];
  const done = await app.run(async (signal) => {
    attempts = ranked(await race(app.agent, task, models, signal));
    if (signal.aborted) throw new Error(`Interrupted.${kept(attempts)}`);
  });
  if (!done) return;
  app.list(attempts.flatMap((t) => [describeAttempt(t), ...t.report.replace(/\n\n\[harness\][\s\S]*$/, "").split("\n").slice(0, 12).map((l) => `   ${l}`), ""]), "");
  const ready = attempts.filter((t) => t.branch);
  if (!ready.length) return app.print("No attempt changed anything.");
  for (;;) {
    const options = [...ready.map((t) => `Use ${describeAttempt(t)}`), ...ready.map((t) => `Show what ${t.number} changed`), "Use none, and keep the branches"];
    const at = await app.front.pick("Which result? Using one deletes the branches of the others.", options);
    if (at === null || at === options.length - 1) return app.print(`Nothing was changed.${kept(attempts)}`);
    const chosen = ready[at % ready.length]!;
    if (at >= ready.length) {
      app.front.print(app.front.theme.diff(printable((await branchChanges(root, chosen.branch!))?.patch ?? "")));
      continue;
    }
    try {
      await app.agent.adopt(chosen, task);
    } catch (err) {
      return app.print(`The changes don't fit the files as they are now, so nothing was changed: ${(err as Error).message}.${kept(attempts)}`);
    }
    for (const t of ready) await deleteBranch(root, t.branch!).catch(() => {});
    return app.print(`The changes of ${chosen.number} are in your files, not committed. /undo takes them back.`);
  }
}

const kept = (attempts: Attempt[]) => {
  const names = attempts.flatMap((t) => (t.branch ? [t.branch] : []));
  return names.length ? ` Branches: ${names.join(", ")}` : "";
};

async function checks(app: App, a: string) {
  const { settings, root, stateDir } = app.parts;
  const now = checksFor(settings, root);
  const show = () => app.list(KINDS.flatMap((k) => (checksFor(settings, root)?.[k] ? [`${k.padEnd(8)}${checksFor(settings, root)![k]}`] : [])), "No checks for this project. Set one with /checks test <command>.");
  if (!a) return show();
  if (a === "run") {
    if (!now) return show();
    await app.run(async (signal) => {
      const r = await runChecks(now, app.agent.workspace, signal, (text) => app.front.ui.info(text));
      if (!r) return;
      app.print(r.passed ? r.summary : `${r.summary}\n${r.problem}`);
      if (!r.passed) app.agent.note(`The user ran the checks. ${r.problem}`);
    });
    return;
  }
  const [first = "", ...rest] = a.split(/\s+/);
  const removing = first === "unset";
  const kind = (removing ? rest[0] : first) as (typeof KINDS)[number];
  const command = a.slice(first.length).trim();
  if (!KINDS.includes(kind) || !command) throw new Error("Use /checks <format|lint|test> <command>, /checks unset <format|lint|test>, or /checks run.");
  const next: Checks = { ...(now ?? { rounds: 3 }), [kind]: removing ? undefined : command };
  saveSetting(["checks", root], next, stateDir);
  settings.checks = { [root]: next, ...Object.fromEntries(Object.entries(settings.checks).filter(([folder]) => folder !== root)) };
  show();
}
