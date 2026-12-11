// Turns a web page into text a model can read. Works through the page once, so a hostile page can't make it slow.
const SKIP = new Set(["script", "style", "noscript", "svg", "template", "iframe", "textarea", "select"]);
const BLOCK = new Set(["p", "div", "section", "article", "main", "header", "footer", "nav", "aside", "ul", "ol", "table", "tr", "pre", "blockquote", "form", "dl", "dt", "dd", "figure"]);
const ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", mdash: "—", ndash: "–", hellip: "…", copy: "©", rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“", middot: "·", bull: "•", times: "×", rarr: "→", larr: "←",
};

export const decode = (text: string) =>
  text.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]{1,10});/gi, (whole, name: string) => {
    if (name[0] !== "#") return ENTITIES[name.toLowerCase()] ?? whole;
    const code = /^#x/i.test(name) ? parseInt(name.slice(2), 16) : Number(name.slice(1));
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });

export function htmlToText(html: string, base: URL): { title: string; text: string } {
  const lower = html.toLowerCase();
  let title = "";
  // Collected in pieces: looking at the end of one long, growing string would copy it every time.
  const out: string[] = [];
  let pre = 0;
  let link: { href: string; from: number } | null = null;
  const add = (piece: string) => void (piece && out.push(piece));
  const newline = (n = 1) => {
    if (out.length) out.push(out.pop()!.replace(/ +$/, ""));
    add("\n".repeat(n));
  };
  const text = (raw: string) => {
    const s = decode(raw);
    if (pre) return add(s);
    const flat = s.replace(/\s+/g, " ");
    add(/\s/.test(out.at(-1)?.at(-1) ?? " ") ? flat.trimStart() : flat);
  };

  for (let at = 0; at < html.length; ) {
    const open = html.indexOf("<", at);
    if (open < 0 || !/[a-z/!?]/i.test(html[open + 1] ?? "")) {
      const end = open < 0 ? html.length : open + 1;
      text(html.slice(at, end));
      at = end;
      continue;
    }
    text(html.slice(at, open));
    if (html.startsWith("<!--", open)) {
      const end = html.indexOf("-->", open + 4);
      at = end < 0 ? html.length : end + 3;
      continue;
    }
    const close = html.indexOf(">", open);
    if (close < 0) break;
    const tag = html.slice(open + 1, close);
    const name = /^\/?([a-z0-9]{1,20})/i.exec(tag)?.[1]?.toLowerCase() ?? "";
    const closing = tag[0] === "/";
    at = close + 1;
    if (!closing && (SKIP.has(name) || name === "title")) {
      const end = lower.indexOf(`</${name}`, at);
      if (name === "title" && !title) title = decode(html.slice(at, end < 0 ? at + 300 : end)).replace(/\s+/g, " ").trim().slice(0, 300);
      const after = end < 0 ? -1 : html.indexOf(">", end);
      at = after < 0 ? html.length : after + 1;
    } else if (/^h[1-6]$/.test(name)) {
      newline(2);
      if (!closing) add(`${"#".repeat(Number(name[1]))} `);
    } else if (name === "a") {
      if (link) {
        const words = out.splice(link.from).join("").trim();
        if (words) add(`[${words}](${link.href})`);
      }
      link = null;
      const href = closing ? undefined : /\shref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i.exec(tag.slice(0, 5000));
      const target = href && URL.parse(decode(href[1] ?? href[2] ?? href[3] ?? ""), base);
      // Links within the page say nothing new.
      if (target && /^https?:$/.test(target.protocol) && target.href.split("#")[0] !== base.href.split("#")[0]) link = { href: target.href, from: out.length };
    } else if (name === "br") newline();
    else if (name === "li" && !closing) add("\n- ");
    else if ((name === "td" || name === "th") && closing) add(" | ");
    else if (BLOCK.has(name)) {
      newline(name === "tr" ? 1 : 2);
      if (name === "pre") {
        pre = Math.max(0, pre + (closing ? -1 : 1));
        add("```\n");
      }
    }
  }
  return { title, text: out.join("").replace(/\n[ \t]+\n/g, "\n\n").replace(/\n{3,}/g, "\n\n").trim() };
}
