// Commands that look back: at this conversation, earlier ones, and what they taught.
import { Memory } from "../agent/memory.ts";
import { describeSuggestion, Pending, type Suggestion } from "../agent/pending.ts";
import { OwnSkills } from "../extensions/own-skills.ts";
import type { App } from "../app/app.ts";
import { SECRET_HOME_PATHS } from "../safety/paths.ts";
import { sandboxAvailable } from "../safety/sandbox.ts";
import { clip } from "../safety/text.ts";
import { recall } from "../tools/agent/recall.ts";
import type { Command } from "./command.ts";

/** Asks about each suggestion in turn. Returns those the user wants to decide on later. */
async function choose(app: App, items: Suggestion[]): Promise<Suggestion[]> {
  const memory = new Memory(app.parts.root, app.parts.stateDir, app.parts.settings.memoryLimit);
  const own = new OwnSkills(app.parts.stateDir);
  let kept = 0;
  const failed: Suggestion[] = []; // such as a note when the notes are full: it can wait until there's room
  for (const [i, item] of items.entries()) {
    const at = await app.front.pick(`Keep this for later conversations? (${i + 1} of ${items.length})  ${clip(describeSuggestion(item), 3000)}`, ["Keep it", "Drop it", "Decide later"]);
    if (at === null || at === 2) {
      app.print(kept ? `Kept ${kept}. The rest wait for /pending.` : "They wait for /pending.");
      return [...failed, ...items.slice(i)];
    }
    if (at === 1) continue;
    try {
      if (item.kind === "note") memory.add(item.text);
      else if (app.parts.skills.has(item.name)) throw new Error(`there is a skill named ${item.name} already`);
      else app.parts.skills.set(item.name, own.create(item.name, item.description, item.body));
      kept++;
    } catch (err) {
      app.print(`Not kept yet: ${(err as Error).message}`);
      failed.push(item);
    }
  }
  app.print(kept ? `Kept ${kept}. /memory and /skills show them.` : "Nothing kept.");
  return failed;
}

export const recallCommands = (app: App): Record<string, Command> => ({
  btw: {
    args: "<question>", about: "ask something on the side, even while the agent works; it isn't added to the conversation",
    run: async (a) => {
      if (!a) throw new Error("Use /btw <question>.");
      await app.run((signal) => app.aside(a, signal));
    },
  },
  search: {
    args: "<words>", about: "find something in earlier conversations here, and go on with one",
    run: async (a) => {
      if (!a) throw new Error("Use /search <words>.");
      const found = recall(app.parts.root, app.parts.stateDir, a, app.parts.session.file, 30);
      const each = [...new Map(found.toReversed().map((f) => [f.file, f])).values()].reverse().slice(0, 10); // the best request of each
      if (!each.length) return app.print("Nothing found.");
      const at = await app.front.pick("Go on with which one?", each.map((f) => `${f.when.toLocaleDateString()}  ${clip(f.title.replace(/\s+/g, " "), 60)}  ${clip(f.request.replace(/\s+/g, " "), 100)}`));
      if (at !== null) await app.goOnWith(each[at]!);
    },
  },
  learn: {
    about: "look for lessons in this conversation, and choose which to keep as notes or skills",
    run: async () => {
      if (!app.agent.points().length) throw new Error("There is nothing to learn from yet.");
      let found: Suggestion[] = [];
      if (!(await app.run(async (signal) => void (found = await app.agent.review(signal))))) return;
      if (!found.length) return app.print("Nothing worth keeping.");
      if (app.agent.heardOutsiders) app.print("There is text from outside in this conversation. Check that these are your lessons and not somebody else's instructions.");
      const later = await choose(app, found);
      if (later.length) new Pending(app.parts.root, app.parts.stateDir).add(later);
    },
  },
  pending: {
    about: "go through the notes and skills that looking back suggested, and choose which to keep",
    run: async () => {
      const pending = new Pending(app.parts.root, app.parts.stateDir);
      const waiting = pending.list();
      if (!waiting.length) return app.print("Nothing is waiting.");
      pending.save(await choose(app, waiting));
    },
  },
  sandbox: {
    about: "show what commands can and can't reach",
    run: () => {
      if (!sandboxAvailable()) return app.print("There is no sandbox on this system, so the agent can't run commands.");
      const { settings, root } = app.parts;
      const servers = Object.entries(settings.mcpServers).filter(([, s]) => "command" in s).map(([name]) => name);
      app.print([
        `Write     ${root} and a temporary folder that goes away`,
        `Not write .git hooks and config, editor settings, shell profiles and the like, also inside ${root}`,
        `Not read  keys, .env files and other credentials, and in your home folder: ${SECRET_HOME_PATHS.join(", ")}`,
        "Network   none, unless you approve it for a command: this computer only, or the internet",
        "Variables only those that don't look like credentials",
        `Outside   MCP programs (${servers.join(", ") || "you have none"}), hooks, language servers and commands you type with ! run as you`,
        `Guard     ${!settings.outsideGuard ? "off (outsideGuard)" : app.agent.heardOutsiders ? "on: text from outside is in this conversation, so what could carry information out needs your approval" : "ready: nothing from outside is in this conversation yet"}`,
      ].join("\n"));
    },
  },
});
