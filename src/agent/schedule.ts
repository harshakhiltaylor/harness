// Prompts that run later or repeat, for as long as the harness is open.
const MAX_TASKS = 10;
const MINUTE = 60_000;

export interface Task {
  id: number;
  prompt: string;
  minutes: number;
  repeat: boolean;
  due: number;
  /** The user wrote it, so it may be a command. What the model schedules is only ever sent to the model. */
  byUser: boolean;
}

export class Schedule {
  private tasks: Task[] = [];
  private nextId = 1;
  private now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  add(prompt: string, minutes: number, repeat: boolean, byUser = false): Task {
    if (this.tasks.length >= MAX_TASKS) throw new Error(`${MAX_TASKS} prompts are already scheduled; cancel one first`);
    if (!(minutes >= 1 && minutes <= 24 * 60)) throw new Error("choose a time between 1 minute and 24 hours");
    const task = { id: this.nextId++, prompt, minutes, repeat, byUser, due: this.now() + minutes * MINUTE };
    this.tasks.push(task);
    return task;
  }

  cancel(id: number): boolean {
    const before = this.tasks.length;
    this.tasks = this.tasks.filter((t) => t.id !== id);
    return this.tasks.length < before;
  }

  clear() {
    this.tasks = [];
  }

  list = (): Task[] => [...this.tasks].sort((a, b) => a.due - b.due);

  /** The prompt that should run now, if any. A repeating one is counted from now, so missed times don't pile up. */
  take(): Task | null {
    const task = this.list()[0];
    if (!task || task.due > this.now()) return null;
    if (task.repeat) task.due = this.now() + task.minutes * MINUTE;
    else this.cancel(task.id);
    return task;
  }

  /** Milliseconds until the next one, or null. */
  wait(): number | null {
    const task = this.list()[0];
    return task ? Math.max(0, task.due - this.now()) : null;
  }
}

/** "90s" isn't offered: "5m", "2h" or a plain number of minutes. Null if it's something else. */
export function parseInterval(text: string): number | null {
  const m = /^(\d+)(m|h)?$/.exec(text);
  return m ? Number(m[1]) * (m[2] === "h" ? 60 : 1) : null;
}

export const describeTask = (t: Task, now = Date.now()) =>
  `${t.id}  ${t.repeat ? `every ${t.minutes} min, next` : "once"} in ${Math.max(0, Math.ceil((t.due - now) / MINUTE))} min: ${t.prompt}`;
