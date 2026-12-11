// What the agent needs from a model, whichever program or service runs it.
import type Anthropic from "@anthropic-ai/sdk";
import type { Settings } from "../config/settings.ts";

export interface Message {
  role: "user" | "assistant";
  content: string | Block[];
}
export type Block = Anthropic.Beta.BetaContentBlockParam;

export interface ToolSpec {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  /** We check inputs against the schema ourselves before running the tool. */
  checked: boolean;
}

export interface ModelRequest {
  system: string;
  tools: ToolSpec[];
  messages: Message[];
  effort: Settings["effort"];
  /** False when only text is wanted, as for a summary. */
  useTools: boolean;
  signal: AbortSignal;
  onText(delta: string): void;
  /** Reasoning or progress notes, shown dimmed. */
  onProgress(delta: string): void;
}

export interface ModelReply {
  content: Block[];
  stop: "end_turn" | "tool_use" | "max_tokens" | "refusal" | (string & {});
  refusal?: string;
  /** Size of the conversation including this reply. 0 if the server doesn't say. */
  tokens: number;
  usd: number;
  /** Tool calls whose input couldn't be read, by id, with the reason. */
  unreadable?: Map<string, string>;
}

export interface Model {
  readonly name: string;
  /** The longest conversation, in tokens, that still leaves room for a reply. */
  readonly inputLimit: number;
  readonly seesImages: boolean;
  /** Counts against the spending limit. */
  readonly paid: boolean;
  /** Tools the service runs itself, listed for the user. */
  readonly ownTools: string[];
  /** Looks up the model's limits without running it. Returns anything the user should know. */
  prepare(): Promise<string[]>;
  complete(request: ModelRequest): Promise<ModelReply>;
}

/** A problem that asking again won't fix. The message is written for the user. */
export class ModelError extends Error {}
/** The conversation didn't fit. Summarizing it may help. */
export class TooLongError extends ModelError {}

/** Marks reasoning from local models. Claude only accepts its own, so this must not be sent to it. */
export const LOCAL_SIGNATURE = "local";

const IMAGE_TOKENS = 1500;

/** A rough count, meant to be a little high. */
export function estimateTokens(value: unknown): number {
  let images = 0;
  const text = typeof value === "string" ? value : JSON.stringify(value, (_key, v) => {
    if (v?.type === "base64" && typeof v.data === "string") {
      images++;
      return undefined;
    }
    return v;
  }) ?? "";
  return Math.ceil(text.length / 3.5) + images * IMAGE_TOKENS;
}
