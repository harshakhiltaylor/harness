import { z } from "zod";
import type { OwnSkills } from "../../extensions/own-skills.ts";
import type { Skill } from "../../extensions/skills.ts";
import { showChange } from "../files/diff.ts";
import { prefixLines, type Tool, tool } from "../tool.ts";

/** Lets the model keep what it learned as a skill, with the user's approval each time. */
export function writeSkillTool(own: OwnSkills, skills: Map<string, Skill>): Tool {
  return tool({
    name: "WriteSkill",
    description:
      "Keep a way of working as a skill for later conversations, or improve one you made. Worth it after a task with several steps that is likely to come up again, " +
      "after you got past errors or dead ends, or when the user corrected how you work. Write lessons, not a log of this conversation: the steps that work, " +
      "and each trap with the reason for it. Leave out what is only about this task. You can change or archive only skills you made. The user approves each change.",
    schema: z.strictObject({
      action: z.enum(["create", "patch", "archive"]),
      name: z.string().describe("Small letters, digits and dashes"),
      description: z.string().optional().describe("For create: what it's for and when to use it, in a sentence or two"),
      body: z.string().optional().describe("For create: the instructions, in Markdown"),
      old: z.string().optional().describe("For patch: text in the skill to replace, exactly as it is"),
      new: z.string().optional().describe("For patch: what to put in its place"),
    }),
    action: () => ({ kind: "confirm", reason: "changes what later conversations are told" }),
    preview: (i) => {
      if (i.action === "create") return `new skill ${i.name}: ${i.description ?? ""}\n${prefixLines("+", i.body ?? "")}`;
      if (i.action === "archive") return `archive the skill ${i.name}`;
      try {
        const { body } = own.read(i.name);
        return `skill ${i.name}\n${showChange(body, body.replace(i.old ?? "", () => i.new ?? ""))}`;
      } catch {
        return `skill ${i.name} (can't be changed)`;
      }
    },
    run: async (i) => {
      if (i.action === "archive") {
        own.archive(i.name);
        skills.delete(i.name);
        return "Archived. The user can bring it back with /skills restore.";
      }
      if (i.action === "patch") {
        if (i.old === undefined || i.new === undefined) throw new Error("patch needs old and new");
        skills.set(i.name, own.patch(i.name, i.old, i.new));
        return "Changed.";
      }
      if (!i.description || !i.body) throw new Error("create needs a description and a body");
      if (skills.has(i.name) && !own.madeByAgent(i.name)) throw new Error(`there is a skill named ${i.name} already; choose another name`);
      skills.set(i.name, own.create(i.name, i.description, i.body));
      return "Saved. Later conversations see it in <skills>, and Skill can load it now.";
    },
  });
}
