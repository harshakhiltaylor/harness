import { z } from "zod";
import { type Skill, skillText } from "../../extensions/skills.ts";
import { type Tool, tool } from "../tool.ts";

/** @param used told about each skill that's loaded */
export function skillTool(skills: Map<string, Skill>, used: (skill: Skill) => void = () => {}): Tool {
  return tool({
    name: "Skill",
    description: "Load the full instructions of a skill listed in <skills>. Do this before starting work the skill covers.",
    schema: z.strictObject({ name: z.string() }),
    action: () => ({ kind: "internal" }),
    preview: (i) => i.name,
    run: async (i) => {
      const skill = skills.get(i.name);
      if (!skill || skill.manualOnly) throw new Error(`there is no skill named ${i.name}`);
      used(skill);
      return skillText(skill);
    },
  });
}
