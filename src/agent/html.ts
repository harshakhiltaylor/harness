// The conversation as a web page in one file, to show to someone. Nothing in it can run or load anything.
import type { Message } from "../models/model.ts";

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const ADDED = /<(user-instructions|project-instructions|skills|memory|hook-output|output-style)\b[^>]*>[\s\S]*?<\/\1>\s*/g;

const STYLE = `body{font:16px/1.6 system-ui,sans-serif;max-width:52rem;margin:2rem auto;padding:0 1rem;color:#1c1c1e;background:#fbfaf8}
.user{background:#eeece6;border-radius:.6rem;padding:.7rem 1rem;margin:1.6rem 0 1rem;white-space:pre-wrap}.text{white-space:pre-wrap;margin:1rem 0}
details{margin:.4rem 0;border-left:3px solid #cfcac0;padding-left:.8rem}details.bad{border-color:#b3423a}summary{cursor:pointer;font-family:ui-monospace,monospace;font-size:.85rem;overflow-wrap:anywhere}
pre{background:#f1efea;padding:.7rem;border-radius:.4rem;overflow-x:auto;font-size:.82rem;line-height:1.45}footer{color:#77736a;font-size:.85rem;margin-top:3rem}
@media(prefers-color-scheme:dark){body{color:#e9e7e2;background:#1b1a19}.user{background:#2c2a28}pre{background:#262422}details{border-color:#4a4641}}`;

export function page(messages: Message[], about: { title: string; model: string }): string {
  const results = new Map<string, { text: string; bad: boolean }>();
  for (const m of messages) {
    if (typeof m.content === "string") continue;
    for (const b of m.content) if (b.type === "tool_result") results.set(b.tool_use_id, { text: typeof b.content === "string" ? b.content : "", bad: b.is_error === true });
  }
  const parts = messages.flatMap((m) => {
    if (typeof m.content === "string") return [`<div class="${m.role === "user" ? "user" : "text"}">${esc(m.content.replace(ADDED, "").trim())}</div>`];
    return m.content.map((b) => {
      if (b.type === "text") return b.text.trim() && `<div class="${m.role === "user" ? "user" : "text"}">${esc(b.text.replace(ADDED, "").trim())}</div>`;
      if (b.type !== "tool_use") return "";
      const input = b.input as Record<string, unknown>;
      const short = String(input.path ?? input.command ?? input.pattern ?? input.description ?? input.url ?? "").split("\n")[0]!.slice(0, 120);
      const r = results.get(b.id);
      return `<details${r?.bad ? ' class="bad"' : ""}><summary>${esc(b.name)} ${esc(short)}</summary><pre>${esc(JSON.stringify(input, null, 2).replaceAll("\\n", "\n"))}</pre>${r ? `<pre>${esc(r.text)}</pre>` : ""}</details>`;
    });
  });
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>${esc(about.title)}</title><style>${STYLE}</style></head><body>
${parts.filter(Boolean).join("\n")}
<footer>${esc(about.model)} in harness</footer></body></html>
`;
}
