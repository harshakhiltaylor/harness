// `harness eval`: gives models the same tasks, checks the results by running code, and compares them in numbers.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { Agent } from "../agent/agent.ts";
import { systemPrompt } from "../agent/prompts.ts";
import { Session } from "../agent/session.ts";
import type { UI } from "../agent/types.ts";
import { RULE, type Settings } from "../config/settings.ts";
import { loadAgentKinds } from "../extensions/skills.ts";
import type { Model } from "../models/model.ts";
import { queue } from "../scripts/process.ts";
import { isInside, isSecret } from "../safety/paths.ts";
import { runSandboxed } from "../safety/sandbox.ts";
import { clip } from "../safety/text.ts";

const Task = z.strictObject({
  prompt: z.string().min(1),
  /** Passes if it exits with 0. Runs in the sandbox. */
  check: z.string().min(1),
  /** What the model may run without asking. Anything else that would ask is refused. */
  allow: z.array(z.string().regex(RULE)).default([]),
  maxTurns: z.number().int().positive().default(30),
  minutes: z.number().positive().max(60).default(10),
});
export interface Task extends z.infer<typeof Task> {
  name: string;
  folder: string;
}

export interface Outcome {
  task: string;
  model: string;
  passed: boolean;
  steps: number;
  /** Tool calls that were refused or failed. */
  failedCalls: number;
  seconds: number;
  usd: number;
  /** Why it didn't pass. */
  problem: string;
}

/** Each subfolder with a task.json is a task. Its files/ is the project, and hidden/ is added just before the check. */
export function loadTasks(folder: string): Task[] {
  if (!fs.existsSync(folder)) throw new Error(`There is no folder ${folder}. It should hold one folder for each task.`);
  const names = fs.readdirSync(folder).filter((n) => fs.existsSync(path.join(folder, n, "task.json"))).sort();
  if (!names.length) throw new Error(`No tasks in ${folder}. A task is a folder with a task.json.`);
  return names.map((name) => {
    const file = path.join(folder, name, "task.json");
    const result = Task.safeParse(JSON.parse(fs.readFileSync(file, "utf8")));
    if (!result.success) throw new Error(`${file} is not valid:\n${z.prettifyError(result.error)}`);
    return { name, folder: path.join(folder, name), ...result.data };
  });
}

/** Copies a task's files. Links are left out: one could lead to a private file. */
function copy(from: string, to: string) {
  if (fs.existsSync(from)) fs.cpSync(from, to, { recursive: true, filter: (f) => !fs.lstatSync(f).isSymbolicLink() && !isSecret(f) });
}

export async function runTask(task: Task, model: Model, settings: Settings, signal: AbortSignal): Promise<Outcome> {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "harness-eval-")));
  const root = path.join(base, "project");
  const stateDir = path.join(base, "state"); // no notes, skills or instructions of the user, so results can be compared
  fs.mkdirSync(root);
  const started = Date.now();
  const problems: string[] = [];
  let failedCalls = 0;
  const ui: UI = {
    text() {}, progress() {}, todos() {}, toolStart() {},
    info: (m) => void problems.push(m),
    toolEnd: (_, ok) => void (ok || failedCalls++),
    choose: async () => null,
    ask: async () => ({ answer: "no" }),
  };
  const session = Session.create(root, systemPrompt(root), stateDir);
  const own: Settings = {
    ...settings, mode: "acceptEdits", maxTurns: task.maxTurns, web: false, autoMemory: false, permissions: { allow: task.allow, ask: [], deny: [] },
    hooks: Object.fromEntries(Object.keys(settings.hooks).map((k) => [k, []])) as unknown as Settings["hooks"],
  };
  const agent = new Agent({ model, settings: own, session, ui, root, stateDir, agentKinds: loadAgentKinds(root, stateDir) });
  let passed = false;
  try {
    copy(path.join(task.folder, "files"), root);
    await agent.send(task.prompt, AbortSignal.any([signal, AbortSignal.timeout(task.minutes * 60_000)]));
    agent.workspace.jobs.stopAll();
    copy(path.join(task.folder, "hidden"), root); // after the model is done, so it can't have changed or read them
    const r = await runSandboxed(["/bin/bash", "-c", task.check], { root, network: "localhost", timeoutMs: 120_000, signal });
    passed = r.code === 0;
    if (!passed) problems.push(r.timedOut ? "The check took too long." : `The check failed: ${r.output.trim().slice(-600)}`);
  } catch (err) {
    problems.push((err as Error).message);
  } finally {
    agent.workspace.jobs.stopAll();
    if (isInside(fs.realpathSync.native(os.tmpdir()), base)) fs.rmSync(base, { recursive: true, force: true });
  }
  return {
    task: task.name, model: model.name, passed, steps: session.messages.filter((m) => m.role === "assistant").length, failedCalls,
    seconds: Math.round((Date.now() - started) / 100) / 10, usd: agent.budget.usd, problem: passed ? "" : clip(problems.join("\n"), 1500),
  };
}

export async function runAll(
  tasks: Task[], models: Model[], opts: { repeat: number; settings: Settings; signal: AbortSignal; done(o: Outcome, n: number, of: number): void },
): Promise<Outcome[]> {
  const outcomes: Outcome[] = [];
  const of = tasks.length * models.length * opts.repeat;
  let spent = 0;
  for (const model of models) {
    await model.prepare();
    const inLine = queue(() => opts.settings.parallel ?? (model.paid ? 4 : 1));
    const runs = tasks.flatMap((t) => Array.from({ length: opts.repeat }, () => t));
    await Promise.all(runs.map((task) => inLine(async () => {
      if (opts.signal.aborted) return;
      const left = opts.settings.maxCostUsd - spent;
      const outcome: Outcome = model.paid && left <= 0
        ? { task: task.name, model: model.name, passed: false, steps: 0, failedCalls: 0, seconds: 0, usd: 0, problem: "Not run: the budget is used up (maxCostUsd in settings)." }
        : await runTask(task, model, { ...opts.settings, maxCostUsd: Math.max(left, 0.01) }, opts.signal);
      spent += outcome.usd;
      outcomes.push(outcome);
      opts.done(outcome, outcomes.length, of);
    })));
  }
  return outcomes;
}

const average = (list: number[]) => (list.length ? list.reduce((a, b) => a + b, 0) / list.length : 0);

/** A table with a row for each model, and one for each task. */
export function report(outcomes: Outcome[]): string {
  const models = [...new Set(outcomes.map((o) => o.model))];
  const tasks = [...new Set(outcomes.map((o) => o.task))].sort();
  const passed = (list: Outcome[]) => `${list.filter((o) => o.passed).length}/${list.length}`;
  const rows = [["Model", "Passed", "Steps", "Failed calls", "Seconds", "Cost", "Cost per pass"], ...models.map((m) => {
    const own = outcomes.filter((o) => o.model === m);
    const usd = own.reduce((n, o) => n + o.usd, 0);
    const wins = own.filter((o) => o.passed).length;
    return [m, passed(own), average(own.map((o) => o.steps)).toFixed(1), average(own.map((o) => o.failedCalls)).toFixed(1),
      average(own.map((o) => o.seconds)).toFixed(1), `$${usd.toFixed(4)}`, wins ? `$${(usd / wins).toFixed(4)}` : "-"];
  })];
  const byTask = [["Task", ...models], ...tasks.map((t) => [t, ...models.map((m) => passed(outcomes.filter((o) => o.task === t && o.model === m)))])];
  return [rows, byTask].map((table) => {
    const widths = table[0]!.map((_, c) => Math.max(...table.map((r) => r[c]!.length)));
    return table.map((r) => r.map((cell, c) => cell.padEnd(widths[c]!)).join("  ").trimEnd()).join("\n");
  }).join("\n\n");
}
