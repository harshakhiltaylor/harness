// Finds what was said in earlier conversations about this project. Plain text search: nothing is sent anywhere.
import { z } from "zod";
import { Session, type Told } from "../../agent/session.ts";
import { clip, redact } from "../../safety/text.ts";
import { byWords, passage } from "../search/meaning.ts";
import { type Tool, tool } from "../tool.ts";

const MAX_SESSIONS = 200;

export interface Found extends Told {
  file: string;
  title: string;
  when: Date;
  /** The conversation it's from had something from the web or an outside tool in it. */
  outsiders: boolean;
}

/** Requests in earlier conversations that fit the words, best first. */
export function recall(root: string, stateDir: string, query: string, except = "", count = 5): Found[] {
  const all = Session.list(root, stateDir).filter((s) => s.file !== except).slice(0, MAX_SESSIONS).flatMap((s): Found[] => {
    try {
      const { told, outsiders } = Session.told(s.file);
      return told.map((t) => ({ ...t, file: s.file, title: s.title, when: s.when, outsiders }));
    } catch {
      return []; // damaged
    }
  });
  const found = byWords(all.map((t, i) => passage(t.title, i, `${t.request}\n${t.answer}`)), query).map((i) => all[i]!);
  return found.slice(0, count);
}

export const recallTool = (root: string, stateDir: string, current: () => string, heard: () => void): Tool => ({
  ...tool({
    name: "Recall",
    description:
      "Search earlier conversations about this project: what was asked, decided and tried. Use it when the user refers to something from before, or before redoing work that may have been done. " +
      "Files may have changed since, so check them.",
    schema: z.strictObject({ query: z.string().min(1).max(500).describe("words that were likely used") }),
    action: () => ({ kind: "internal" }), // only this project's own conversations
    preview: (i) => i.query,
    run: async (i) => {
      const found = recall(root, stateDir, i.query, current());
      if (found.some((f) => f.outsiders)) heard();
      return found.map((f) => `${f.when.toISOString().slice(0, 10)}  ${clip(f.title.replace(/\s+/g, " "), 80)}\nAsked: ${clip(f.request, 600)}\nAnswered: ${clip(redact(f.answer), 1500) || "(nothing)"}`).join("\n\n") || "Nothing found.";
    },
  }),
  mainOnly: true,
});
