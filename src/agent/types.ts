// What the agent needs from whatever is showing the conversation.

export interface Answer {
  answer: "yes" | "always" | "no";
  note?: string;
}
export interface Todo {
  text: string;
  status: "pending" | "in_progress" | "done";
}
/** One use of a tool, as shown to the user. */
export interface ToolCall {
  id: string;
  name: string;
  /** What it's about to do. The first line is the most important part. */
  preview: string;
  /** Others run at the same time, so what comes back needs a label. */
  parallel: boolean;
  /** What the tool was given, without credentials. */
  input?: unknown;
  /** Set for a subagent's calls: what to call it, and the Agent call that started it. */
  agent?: { label: string; call: string | undefined } | undefined;
}
export interface Approval {
  /** The call it's about. */
  call?: string;
  tool: string;
  preview: string;
  reason: string;
  /** False if it has to be asked every time. */
  canAlways: boolean;
  /** The subagent, script, workflow or extension asking, if it's one. */
  agent?: string | undefined;
}
export interface UI {
  todos(items: Todo[]): void;
  text(delta: string): void;
  progress(delta: string): void;
  info(message: string): void;
  toolStart(call: ToolCall): void;
  toolEnd(call: ToolCall, ok: boolean, output: string): void;
  /** Asks the user to pick an option or type their own answer. Null if nobody answers. */
  choose: Choose;
  ask(q: Approval, signal: AbortSignal): Promise<Answer>;
}


export type Choose = (q: { question: string; detail?: string; options: string[] }, signal: AbortSignal) => Promise<string | null>;
