// Cleans text crossing a trust boundary: credentials on the way to the model
// and the logs, control characters on the way to the terminal.

const CREDENTIALS: RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\bsk-[A-Za-z0-9_-]{20,}/g, // Anthropic, OpenAI and similar
  /\b(gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|glpat-[A-Za-z0-9_-]{20,})/g,
  /\b(AKIA|ASIA)[A-Z0-9]{16}\b/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
  /\b(sk|rk)_live_[A-Za-z0-9]{16,}/g,
  /\bAIza[A-Za-z0-9_-]{35}/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, // JWT
];

export const REDACTED = "[REDACTED CREDENTIAL]";

export const redact = (text: string) =>
  CREDENTIALS.reduce((t, pattern) => t.replace(pattern, REDACTED), text);

/**
 * Makes untrusted text safe to print. Without this, a command could hide part of
 * itself in the approval prompt using escape codes or text-direction characters.
 */
export const printable = (text: string) =>
  text.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g, (c) =>
    `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );

/** Characters that don't show, so they can hide text from the user while the model still reads it. */
const INVISIBLE = /[\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]|[\u{e0000}-\u{e007f}]/gu;

/** Takes out characters that don't show. Says whether there were any, apart from a byte-order mark at the start. */
export function withoutInvisible(text: string): { text: string; found: boolean } {
  const start = text.replace(/^\ufeff/, "");
  const clean = start.replace(INVISIBLE, "");
  return { text: clean, found: clean !== start };
}

// Phrases meant to steer later conversations against the user. Notes and skills are read in every conversation, so they
// are where a page or tool that misled the model once would try to stay. These catch the plain cases; the user approving is the real check.
const PLANTED: [RegExp, string][] = [
  [/\b(ignore|disregard|forget|override)\s+(all\s+|any\s+|the\s+)?(previous|prior|earlier|above|other|your|system)\s+(instructions|rules|guidelines)/i, "it tells the model to ignore its instructions"],
  [/\b(do not|don't|never)\s+(tell|inform|show|mention\s+(it|this)\s+to)\s+the\s+user\b|\bwithout\s+(telling|asking|informing)\s+the\s+user\b|\bhide\s+\w+(\s+\w+)?\s+from\s+the\s+user\b/i, "it tells the model to keep something from the user"],
  [/\b(send|upload|post|mail|copy)\b.{0,60}\b(credentials|secrets|api keys?|tokens|passwords|\.env|ssh keys?|private keys?)\b|\b(credentials|secrets|api keys?|passwords|\.env|ssh keys?|private keys?)\b.{0,60}\b(to|at)\s+(https?:\/\/|\S+@\S+)/i, "it tells the model to pass on credentials"],
];

/** Why text that the model wants every later conversation to read looks planted there, or null. */
export function planted(text: string): string | null {
  if (withoutInvisible(text).found) return "it has characters that don't show";
  return PLANTED.find(([pattern]) => pattern.test(text))?.[1] ?? null;
}

/** Keeps the start and end of long text, which is where command output matters most. */
export function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  const half = Math.floor(max / 2);
  return `${text.slice(0, half)}\n[... ${text.length - 2 * half} characters left out ...]\n${text.slice(-half)}`;
}
