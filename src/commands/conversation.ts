// Commands about the conversation and the changes made in it.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { systemPrompt } from "../agent/prompts.ts";
import { type Point, Session } from "../agent/session.ts";
import type { App } from "../app/app.ts";
import { printable } from "../safety/text.ts";
import type { Command } from "./command.ts";

const INIT = `Look through this project and write an AGENTS.md at its root (improve it if there is one). It should tell a \
coding agent what it can't guess: the commands to build, test and run a single test; how the parts fit together; and conventions \
that differ from the usual. Check each command against the project's files. Keep it under 60 lines and leave out generic advice.`;

export const conversationCommands = (app: App): Record<string, Command> => ({
  clear: {
    about: "start a new conversation",
    run: () => {
      app.agent = app.start(Session.create(app.parts.root, systemPrompt(app.parts.root), app.parts.stateDir), app.agent.mode);
      app.print("Started a new conversation.");
    },
  },
  resume: { about: "choose an earlier conversation", run: () => app.resume() },
  branch: { about: "continue in a copy of this conversation, keeping the original", run: () => {
    app.agent = app.start(app.parts.session.copy(), app.agent.mode);
    app.print("Now in a copy. /resume has the original.");
  } },
  rewind: { about: "go back to an earlier request: its files, the conversation, or both", run: () => rewind(app) },
  tree: { about: "show all requests, and go to another branch", run: () => tree(app) },
  name: {
    args: "<name>", about: "name this conversation, for /resume",
    run: (a) => {
      if (!a) return app.print(app.parts.session.name || "It has no name. Use /name <name>.");
      app.parts.session.append({ type: "name", name: a.slice(0, 100) });
      app.print(`Named ${a.slice(0, 100)}`);
    },
  },
  undo: {
    about: "undo the agent's latest file changes",
    run: async () => {
      const commands = await includeCommands(app, app.agent.workspace.changedByCommands());
      if (commands !== null) app.list(app.agent.undo(commands), "Nothing to undo.");
    },
  },
  diff: { about: "show what the agent's edits changed in this conversation", run: () => app.front.print(app.front.theme.diff(printable(app.agent.workspace.diff())) || "The agent hasn't changed any files.") },
  compact: { args: "[what to keep]", about: "replace all but the latest messages with a summary", run: (a) => app.run((signal) => app.agent.compact(signal, undefined, a)) },
  prune: {
    about: "take long output of earlier tool calls out of the conversation, keeping the calls and the latest steps",
    run: () => {
      const freed = app.agent.prune();
      app.print(freed ? `Took out about ${freed.toLocaleString("en-US")} tokens of old tool output.` : "There is no long output of earlier tool calls to take out.");
    },
  },
  context: { about: "show how full the conversation is, and what fills it", run: () => app.print(`${app.agent.filling().slice(0, 12).map((f) => `${`~${f.tokens.toLocaleString("en-US")}`.padStart(9)}  ${f.what}`).join("\n")}\n${app.agent.contextTokens.toLocaleString("en-US")} tokens; summarized automatically after ${app.agent.compactAt.toLocaleString("en-US")}`) },
  export: {
    args: "[file]", about: "save the conversation as Markdown, or as a web page if the name ends in .html",
    run: (a) => {
      const file = path.resolve(app.parts.root, a || `conversation-${new Date().toISOString().slice(0, 19).replace(/:/g, "-")}.md`);
      fs.writeFileSync(file, /\.html?$/i.test(file) ? app.agent.page() : app.agent.transcript(), { flag: "wx", mode: 0o600 }); // never over an existing file
      app.print(`Saved to ${file}`);
    },
  },
  copy: {
    about: "copy the last answer",
    run: () => {
      const answer = app.agent.lastAnswer();
      if (!answer) return app.print("There is no answer to copy yet.");
      execFileSync("/usr/bin/pbcopy", { input: answer });
      app.print("Copied.");
    },
  },
  "pr-comments": { args: "[number]", about: "show a pull request's comments to the agent; uses your gh", run: (a) => {
    app.shell(pullRequestComments(a));
    app.agent.hearOutsiders(); // anyone can comment
  } },
  init: { about: "have the agent write an AGENTS.md for this project", run: () => app.run((signal) => app.agent.send(INIT, signal)) },
});

/** Your own gh is needed, since the sandbox keeps the agent away from your GitHub login. */
function pullRequestComments(number: string): string {
  if (!/^\d*$/.test(number)) throw new Error("Use /pr-comments 123, or leave the number out for this branch's pull request.");
  const line = "\\(.path):\\(.line // .original_line) \\(.user.login): \\(.body)";
  return `n=$(gh pr view ${number} --json number --jq .number) && gh pr view "$n" --comments && echo "--- on the code" && gh api "repos/{owner}/{repo}/pulls/$n/comments" --paginate --jq '.[] | "${line}"'`;
}

/** Whether to restore files that changed while commands ran, too. The user may have changed them in an editor. Null to do nothing. */
async function includeCommands(app: App, files: string[]): Promise<boolean | null> {
  if (!files.length) return true;
  const names = files.slice(0, 8).join(", ") + (files.length > 8 ? ` and ${files.length - 8} more` : "");
  const at = await app.front.pick(`These files changed while commands ran, by the command or by you: ${names}. Restore them too?`, ["Yes", "No, leave those as they are"]);
  return at === null ? null : at === 0;
}

/** All requests, drawn like a history of commits: a branch is set in, and the line that goes on is not. */
export function drawTree(all: Point[], here: number | null): { turn: number; line: string }[] {
  const route = new Set<number>();
  for (let at = all.find((p) => p.turn === here); at; at = all.find((p) => p.turn === at!.parent)) route.add(at.turn);
  const draw = (parent: number | null, depth: number): { turn: number; line: string }[] => {
    const children = all.filter((p) => p.parent === parent);
    // The branch we're on comes last, so that it reads on from its parent.
    const main = children.find((p) => route.has(p.turn)) ?? children.at(-1);
    return [...children.filter((p) => p !== main), ...(main ? [main] : [])].flatMap((p) => {
      const inner = p === main ? depth : depth + 1;
      const files = new Set(p.edits.map((e) => e.file)).size;
      const about = [...(files ? [`${files} file${files > 1 ? "s" : ""}`] : []), ...(p.turn === here ? ["you are here"] : [])];
      const line = `${"│ ".repeat(inner)}${route.has(p.turn) ? "●" : "○"} ${p.text.replace(/\s+/g, " ").slice(0, 70)}${about.length ? `  (${about.join(", ")})` : ""}`;
      return [{ turn: p.turn, line }, ...draw(p.turn, inner)];
    });
  };
  return draw(null, 0);
}

async function tree(app: App) {
  const { session } = app.parts;
  const lines = drawTree([...session.all.values()], session.here?.turn ?? null);
  if (!lines.length) return app.print("There are no requests yet.");
  const at = await app.front.pick("Go to the end of which request? What you ask next continues from there.", lines.map((l) => l.line));
  if (at === null) return;
  const { turn } = lines[at]!;
  if (turn === session.here?.turn) return app.print("You are there already.");
  const what = await app.front.pick("Take what along?", [
    "The files and the conversation as they were then",
    "The same, and tell the model what was tried on the branch you're leaving",
    "Only the conversation; leave the files as they are now",
  ]);
  if (what === null) return;
  const commands = what === 2 ? true : await includeCommands(app, app.agent.workspace.changedByCommandsUntil(session.editsUpTo(turn)));
  if (commands === null) return;
  let tried = "";
  if (what === 1 && !(await app.run(async (signal) => void (tried = await app.agent.describeBranch(signal))))) return;
  if (what === 1 && !tried) return app.print("Couldn't describe this branch, so nothing was changed.");
  const report = app.agent.go(turn, what !== 2, commands);
  if (tried) app.agent.note(`The user came here from another branch of this conversation, where this was tried:\n${tried}`);
  app.list([...report, `Now after: ${session.here!.text}`], "");
}

async function rewind(app: App) {
  const points = app.agent.points().slice(-20);
  if (!points.length) return app.print("There is nothing to go back to yet.");
  const at = await app.front.pick("Go back to just before which request?", points.map((p) => p.text));
  if (at === null) return;
  const what = await app.front.pick("Restore what?", ["Files and conversation", "Conversation only", "Files only"]);
  if (what === null) return;
  const { turn } = points[at]!;
  const commands = what === 1 ? true : await includeCommands(app, app.agent.workspace.changedByCommands(turn));
  if (commands === null) return;
  const report = app.agent.rewind(turn, { files: what !== 1, conversation: what !== 2, commands });
  app.list(report, "No files needed restoring.");
  if (what !== 2) app.print(`Back to before: ${points[at]!.text}`);
}
