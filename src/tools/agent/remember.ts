import { z } from "zod";
import { type Memory, TOPIC } from "../../agent/memory.ts";
import { type Tool, tool } from "../tool.ts";

/** @param auto whether a note may be added without asking right now */
export function rememberTool(memory: Memory, auto: { on: boolean; allowed(): boolean; saved(note: string): void }): Tool {
  const where = (topic?: string) => (topic ? ` under ${topic}` : "");
  return tool({
    name: "Remember",
    description:
      "Notes about this project for later conversations, such as a decision, a preference the user stated, or something that took long to find out. " +
      "Don't save what the code or AGENTS.md already says. Keep details under a topic: <memory> lists topics by name, and read opens one. " +
      "To remove or replace a note, give its number. The notes without a topic have a limit: when they're full, shorten, merge or remove some first." +
      (auto.on ? " Save such notes by yourself as you come across them, without being asked." : ""),
    schema: z.strictObject({
      action: z.enum(["add", "replace", "remove", "read"]),
      note: z.string().optional(),
      number: z.number().int().optional(),
      topic: z.string().regex(TOPIC, "topics use small letters, digits and dashes").optional(),
    }),
    action: (i) =>
      i.action === "read" || (i.action === "add" && auto.allowed()) ? { kind: "internal" } : { kind: "confirm", reason: "changes what later conversations are told" },
    preview: (i) =>
      i.action === "add" ? `${i.note ?? ""}${where(i.topic)}` : i.action === "read" ? `read ${i.topic ?? "all"}`
        : i.action === "replace" ? `replace${where(i.topic)}: ${memory.notes(i.topic)[(i.number ?? 0) - 1] ?? "(no such note)"}\nwith: ${i.note ?? ""}`
        : `remove${where(i.topic)}: ${memory.notes(i.topic)[(i.number ?? 0) - 1] ?? "(no such note)"}`,
    run: async (i) => {
      if (i.action === "read") return memory.notes(i.topic).map((n, k) => `${k + 1}. ${n}`).join("\n") || "There are no notes here.";
      if (i.action === "remove") return `Removed: ${memory.remove(i.number ?? 0, i.topic)}`;
      if (i.action === "replace") return `Replaced: ${memory.replace(i.number ?? 0, i.note ?? "", i.topic)}`;
      if (!i.note) throw new Error("note is needed");
      memory.add(i.note, i.topic);
      if (auto.allowed()) auto.saved(`${i.note}${where(i.topic)}`);
      return "Saved.";
    },
  });
}
