// Several attempts at the same task, each in its own copy of the project. The user picks one.
import type { Agent } from "./agent.ts";
import type { CheckResult } from "./checks.ts";

export interface Attempt {
  number: number;
  model: string;
  /** Null if it changed nothing or failed. */
  branch: string | null;
  stat: string;
  checks: CheckResult | null;
  report: string;
  seconds: number;
}

/** Attempts by the same model would come out much the same, so each is pointed in its own direction. */
const DIRECTIONS = [
  "Prefer the smallest change that fully solves it.",
  "Prefer the design that will be easiest to read and extend, even if the change is larger.",
  "Start from how it can fail: edge cases, wrong input, things happening at the same time.",
  "Before you settle, think of the approach most would take first, and look for a better one.",
];

export const racePrompt = (task: string, number: number, sameModel: boolean) =>
  `${task}\n\n[harness] Others work on this task separately, and the user will choose one result. Finish it completely, and test it if you can.${sameModel ? ` ${DIRECTIONS[(number - 1) % DIRECTIONS.length]}` : ""} In your report, say how you did it and what its weak points are.`;

export function describeAttempt(a: Attempt): string {
  const checks = a.checks ? a.checks.summary : a.branch ? "not checked" : "";
  return [`${a.number}. ${a.model}`, a.branch ? a.stat : "no changes", checks, `${a.seconds} s`].filter(Boolean).join(" · ");
}

/** Best first: passing checks, then any changes at all, then in order. */
export const ranked = (attempts: Attempt[]) => {
  const score = (a: Attempt) => (a.branch ? 1 : 0) + (a.checks?.passed ? 2 : 0) - (a.checks && !a.checks.passed ? 0.5 : 0);
  return [...attempts].sort((a, b) => score(b) - score(a) || a.number - b.number);
};

export async function race(agent: Agent, task: string, models: string[], signal: AbortSignal): Promise<Attempt[]> {
  return Promise.all(models.map((model, i) => agent.attempt(racePrompt(task, i + 1, models.filter((m) => m === model).length > 1), model, i + 1, signal)));
}
