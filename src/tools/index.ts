// The tools that work the same in every conversation. The agent adds the ones that need its own state.
import { EDIT } from "./files/edit.ts";
import { NOTEBOOK_EDIT } from "./files/notebook.ts";
import { READ } from "./files/read.ts";
import { WRITE } from "./files/write.ts";
import { GLOB } from "./search/glob.ts";
import { GREP } from "./search/grep.ts";
import { BASH } from "./shell/bash.ts";
import { JOB } from "./shell/job.ts";
import type { Tool } from "./tool.ts";

export const TOOLS: Tool[] = [READ, EDIT, WRITE, NOTEBOOK_EDIT, GLOB, GREP, BASH, JOB];
