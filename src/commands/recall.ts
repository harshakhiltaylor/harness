// Commands that look back: at this conversation, earlier ones, and what they taught.
import { Memory } from "../agent/memory.ts";
import type { App } from "../app/app.ts";
import { SECRET_HOME_PATHS } from "../safety/paths.ts";
import { sandboxAvailable } from "../safety/sandbox.ts";
import { clip } from "../safety/text.ts";
import { recall } from "../tools/agent/recall.ts";
import type { Command } from "./command.ts";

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
    about: "look for lessons in this conversation, and choose which to keep as notes",
    run: async () => {
      if (!app.agent.points().length) throw new Error("There is nothing to learn from yet.");
      let lessons: string[] = [];
      if (!(await app.run(async (signal) => void (lessons = await app.agent.learn(signal))))) return;
      if (!lessons.length) return app.print("Nothing worth keeping.");
      if (app.agent.heardOutsiders) app.print("There is text from outside in this conversation. Check that these are your lessons and not somebody else's instructions.");
      const memory = new Memory(app.parts.root, app.parts.stateDir, app.parts.settings.memoryLimit);
      let kept = 0;
      for (const [i, lesson] of lessons.entries()) {
        const at = await app.front.pick(`Keep this for later conversations? (${i + 1} of ${lessons.length})  ${lesson}`, ["Keep it", "Skip it", "Skip the rest"]);
        if (at === null || at === 2) break;
        if (at === 1) continue;
        try {
          memory.add(lesson);
        } catch (err) {
          app.print(`Not kept: ${(err as Error).message}`);
          break;
        }
        kept++;
      }
      app.print(kept ? `Kept ${kept}. /memory shows and removes them.` : "Nothing kept.");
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
