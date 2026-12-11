// Commands that change how the harness behaves.
import { Memory } from "../agent/memory.ts";
import { type App, toMode } from "../app/app.ts";
import { type Mode, saveSetting, type Settings } from "../config/settings.ts";
import { listModels, openModel } from "../models/open.ts";
import { redact } from "../safety/text.ts";
import type { ThemeName } from "../ui/theme.ts";
import type { Command } from "./command.ts";

export const EFFORTS: Settings["effort"][] = ["low", "medium", "high", "xhigh", "max"];
const THEMES: ThemeName[] = ["dark", "light", "high-contrast", "plain"];

export const settingsCommands = (app: App): Record<string, Command> => ({
  mode: {
    args: "[default|acceptEdits|plan|auto]", about: "show or change the permission mode (Shift+Tab)",
    run: (a) => {
      if (a) app.agent.setMode(toMode(a));
      app.print(`Mode: ${app.agent.mode}`);
    },
  },
  model: { args: "[name]", about: "show the models you can use, or change model", run: (a) => chooseModel(app, a) },
  effort: {
    args: "[low|medium|high|xhigh|max]", about: "how hard the model thinks",
    run: (a) => {
      if (a && !EFFORTS.includes(a as Settings["effort"])) throw new Error(`Use ${EFFORTS.join(", ")}.`);
      if (a) app.parts.settings.effort = a as Settings["effort"];
      app.print(`Effort: ${app.parts.settings.effort}`);
    },
  },
  permissions: {
    args: "[reset]", about: "show the rules in force; reset forgets this session's approvals",
    run: (a) => {
      if (a === "reset") app.agent.forgetApprovals();
      app.list([`Mode: ${app.agent.mode}`, ...app.agent.permissions()], "");
    },
  },
  memory: {
    args: "[topic] [forget <number>]", about: "show or remove notes kept for later conversations",
    run: (a) => {
      const memory = new Memory(app.parts.root, app.parts.stateDir, app.parts.settings.memoryLimit);
      const m = /^(?:(?!forget\b)(\S+)\s*)?(?:forget (\d+))?$/.exec(a);
      if (!m) throw new Error("Use /memory, /memory <topic>, or add: forget <number>");
      const topic = m[1];
      if (m[2]) app.print(`Removed: ${memory.remove(Number(m[2]), topic)}`);
      const topics = topic ? [] : memory.topics().map((t) => `${t.name}  ${t.notes} notes; /memory ${t.name} shows them`);
      app.list([...memory.notes(topic).map((n, i) => `${i + 1}  ${n}`), ...topics], topic ? `No notes under ${topic}.` : "No notes for this project.");
    },
  },
  style: {
    args: "[name]", about: "how answers are written",
    run: async (a) => {
      const styles = [...(app.parts.styles?.values() ?? [])];
      const all = ["default  the normal way", ...styles.map((s) => `${s.name}  ${s.description}`)];
      const at = a ? ["default", ...styles.map((s) => s.name)].indexOf(a) : await app.front.pick(`Which style? Now ${app.style?.name ?? "default"}`, all);
      if (at === null) return;
      if (at < 0) throw new Error(`There is no style "${a}". Add one at ${app.parts.stateDir}/styles/${a}.md`);
      app.style = styles[at - 1] ?? null;
      app.agent.setStyle(app.style);
      app.print(`Style: ${app.style?.name ?? "default"}`);
    },
  },
  vim: { about: "switch vim keys on or off", run: () => app.print(`Vim keys: ${app.front.toggleVim() ? "on" : "off"}`) },
  config: {
    args: "[<setting> <value> | unset <setting>]", about: "show your settings, or change one for good",
    run: (a) => {
      const [name = "", ...rest] = a.split(/\s+/);
      if (!name) {
        const flat = (value: object, prefix = ""): string[] => Object.entries(value).flatMap(([k, v]) =>
          v && typeof v === "object" && !Array.isArray(v) && Object.keys(v).length ? flat(v, `${prefix}${k}.`) : v === undefined ? [] : [`${`${prefix}${k}`.padEnd(26)}${JSON.stringify(v)}`]);
        return app.print(redact([`${app.parts.stateDir}/settings.json, with the defaults filled in:`, ...flat(app.parts.settings)].join("\n")));
      }
      const removing = name === "unset";
      const setting = removing ? rest[0] : name;
      const text = a.slice(name.length).trim();
      if (!setting || !text) throw new Error("Use /config <setting> <value>, or /config unset <setting>.");
      let value: unknown = text;
      try {
        value = JSON.parse(text);
      } catch {} // plain words are text
      app.print(`Saved in ${saveSetting(setting, removing ? undefined : value, app.parts.stateDir)}. It applies the next time you start the harness.`);
    },
  },
  theme: {
    args: `[${THEMES.join("|")}]`, about: "change the colours",
    run: (a) => {
      if (a && !THEMES.includes(a as ThemeName)) throw new Error(`Use ${THEMES.join(", ")}.`);
      if (a) app.front.theme.name = a as ThemeName;
      app.print(`Theme: ${app.front.theme.name}`);
    },
  },
});

async function chooseModel(app: App, name: string) {
  const { settings } = app.parts;
  if (!name) {
    const names = await listModels(settings);
    const at = await app.front.pick(`Which model? Now ${app.parts.model.name}`, names);
    if (at === null) return;
    name = names[at]!;
  }
  await useModel(app, name);
  app.print(`Model: ${app.parts.model.name}`);
}

/** Changes to another model, if it can be used. */
export async function useModel(app: App, name: string) {
  const next = openModel(name, app.parts.settings);
  if (await app.check(next)) {
    app.parts.model = next;
    app.agent.setModel(next);
  }
}
