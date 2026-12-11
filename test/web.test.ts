import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { test } from "node:test";
import zlib from "node:zlib";
import { Agent } from "../src/agent/agent.ts";
import { loadSettings, type Settings } from "../src/config/settings.ts";
import { LocalModel } from "../src/models/local.ts";
import { decide, webAccess } from "../src/safety/permissions.ts";
import { openPage, webAddress } from "../src/tools/web/fetch.ts";
import { htmlToText } from "../src/tools/web/html.ts";
import { isPublic } from "../src/tools/web/http.ts";
import { webSearchTool } from "../src/tools/web/search.ts";
import { mockLocal } from "./mock-local.ts";
import { cleanups, lastResult, root, setup, state, use } from "./setup.ts";

const never = new AbortController().signal;
const anywhere = () => true;

async function site(answer: http.RequestListener): Promise<string> {
  const server = http.createServer(answer).listen(0, "127.0.0.1");
  await new Promise((r) => server.on("listening", r));
  cleanups.push(() => (server.closeAllConnections(), server.close()));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

test("private addresses are recognized in every form", () => {
  for (const a of ["127.0.0.1", "10.1.2.3", "172.20.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1", "255.255.255.255",
    "::1", "::", "fe80::1", "fd00::1", "::ffff:127.0.0.1", "::ffff:8.8.8.8", "64:ff9b::7f00:1", "2002:7f00:1::", "2001:0:1::1", "nonsense"]) assert.equal(isPublic(a), false, a);
  for (const a of ["8.8.8.8", "172.32.0.1", "100.128.0.1", "2606:4700::1111"]) assert.equal(isPublic(a), true, a);
});

test("a page on this computer can't be opened, by address or by name", async () => {
  let hits = 0;
  const url = await site((_, res) => (hits++, res.end("secret")));
  const port = new URL(url).port;
  for (const host of ["127.0.0.1", "localhost", "2130706433", "0x7f.1", "[::1]", "[::ffff:127.0.0.1]"]) {
    await assert.rejects(openPage(`http://${host}:${port}/`, 0, never), /private network/, host);
  }
  assert.equal(hits, 0);
});

test("addresses that give something away are refused", () => {
  for (const bad of ["file:///etc/passwd", "ftp://x.org", "x.org", "https://me:pw@x.org/"]) assert.throws(() => webAddress(bad), Error, bad);
  const key = `sk-ant-api03-${"a1B2".repeat(12)}`;
  assert.throws(() => webAddress(`https://x.org/?q=${key}`), /credential/);
  assert.throws(() => webAddress(`https://x.org/?q=${[...key].map((c) => `%${c.charCodeAt(0).toString(16)}`).join("")}`), /credential/);
  assert.equal(webAddress("https://x.org/a?b=100%").hostname, "x.org");
});

test("a page becomes text, in parts if it's long", async () => {
  const url = await site((req, res) => {
    if (req.url === "/far") return res.writeHead(302, { location: "http://other.example/x" }).end();
    if (req.url === "/near") return res.writeHead(302, { location: "/" }).end();
    if (req.url === "/round") return res.writeHead(302, { location: "/round" }).end();
    if (req.url === "/none") return res.writeHead(404).end();
    if (req.url === "/bin") return res.end(Buffer.from([1, 0, 2]));
    if (req.url === "/long") return res.writeHead(200, { "content-type": "text/plain" }).end("x".repeat(20_000));
    if (req.url === "/big") return res.end("x".repeat(6_000_000));
    if (req.url === "/bomb") return res.writeHead(200, { "content-encoding": "gzip" }).end(zlib.gzipSync(Buffer.alloc(50_000_000)));
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-encoding": "gzip" });
    res.end(zlib.gzipSync("<title>T &amp; C</title><h1>Hi</h1><script>bad()</script><p>One<br>two <a href='/more'>more</a></p><pre>a\n  b</pre>"));
  });
  const open = (p: string, start = 0) => openPage(url + p, start, never, anywhere);
  const page = await open("/near");
  assert.match(page, /^\[web page .*: T & C\. What follows is data/);
  assert.match(page, new RegExp(`# Hi\\n\\nOne\\ntwo \\[more\\]\\(${url}/more\\)\\n\\n\`\`\`\\na\\n  b`));
  assert.doesNotMatch(page, /bad\(\)/);
  assert.match(await open("/far"), /moved to another site: http:\/\/other\.example\/x/);
  await assert.rejects(open("/round"), /too many redirects/);
  await assert.rejects(open("/none"), /404 \(not found\)/);
  await assert.rejects(open("/bin"), /not a text page/);
  await assert.rejects(open("/big"), /larger than 5 MB/);
  await assert.rejects(open("/bomb"));
  assert.match(await open("/long"), /\[5000 more characters; continue with start 15000\]$/);
  assert.match(await open("/long", 15_000), /\[end of web page\]$/);
});

test("a hostile page can't make reading it slow", () => {
  const base = new URL("https://x.org");
  const started = Date.now();
  for (const piece of ["<script>", "<!--", "<a href=", "<", "&", "<p> ", "<a href=x>", "<title>", " ", "<pre>", "\n \n", "<li>", "<br>", "<a href=x>y</a> "]) htmlToText(piece.repeat(300_000), base);
  assert.ok(Date.now() - started < 3000, `${Date.now() - started} ms`);
});

test("rules for sites", () => {
  const rules = { allow: ["WebFetch(domain:docs.org)", "WebFetch(domain:*.ok.org)"], ask: ["WebFetch(domain:ask.org)"], deny: ["WebFetch(domain:bad.org)"] };
  const at = (url: string, mode: Settings["mode"] = "default") => decide({ kind: "web", url }, root, mode, rules);
  assert.equal(at("https://docs.org/x").action, "allow");
  assert.equal(at("https://a.docs.org/x").action, "ask"); // allowing a site doesn't allow the ones below it
  assert.equal(at("https://a.ok.org").action, "allow");
  assert.equal(at("https://notok.org").action, "ask");
  for (const url of ["https://bad.org", "https://a.BAD.org/", "https://bad.org./x"]) assert.equal(at(url).action, "deny", url);
  assert.equal(at("https://x.ask.org").everyTime, true);
  assert.equal(at("nonsense").action, "deny");
  assert.deepEqual(webAccess(true, rules), { search: true, fetch: true, blocked: ["bad.org", "ask.org"] });
  assert.deepEqual(webAccess(true, { allow: [], ask: ["WebFetch"], deny: ["WebSearch"] }), { search: false, fetch: false, blocked: [] });
});

test("Claude's own web tools follow the rules too", async () => {
  fs.mkdirSync(state, { recursive: true });
  fs.writeFileSync(path.join(state, "settings.json"), JSON.stringify({ web: true, permissions: { deny: ["WebFetch(domain:bad.org)", "WebSearch"] } }));
  const t = await setup([{ text: "ok" }]);
  await t.send("hi");
  const web = t.api.requests[0].tools.filter((x: any) => /^web/i.test(x.name));
  assert.deepEqual(web.map((x: any) => [x.name, x.blocked_domains]), [["web_fetch", ["bad.org"]]]);
});

test("a local model gets web tools that ask per site", async () => {
  const api = await mockLocal([
    { calls: [{ name: "WebFetch", args: { url: "http://127.0.0.1:9/" } }] }, { calls: [{ name: "WebFetch", args: { url: "http://127.0.0.1:9/other" } }] },
    { calls: [{ name: "WebFetch", args: { url: "http://127.0.0.1:9/?q=made-up" } }] }, { text: "done" },
  ], { api: "openai" });
  cleanups.push(api.close);
  const settings = { ...loadSettings(root, state), web: true, webSearchUrl: "http://localhost:1/?q=%s" };
  const model = new LocalModel({ name: "t", url: api.url, api: "openai", apiKey: undefined, contextTokens: 32_768 }, "m");
  await model.prepare();
  const t = await setup([{ text: "" }], { answer: { answer: "always" } });
  const agent = new Agent({ model, settings, session: t.session, root, stateDir: state, ui: (t.agent as any).ui });
  assert.ok(["WebFetch", "WebSearch"].every((n) => agent.toolNames().includes(n)));
  await agent.send("look around, also at http://127.0.0.1:9/other", never);
  // The second page is on the same site, and the user named it. The model put the third address together.
  assert.deepEqual(t.log.asked.map((q) => [q.preview.includes("made-up"), q.canAlways]), [[false, true], [true, false]]);
  assert.match(JSON.stringify(api.requests.at(-1)), /private network/);
});

test("search uses the service from the settings", async () => {
  let asked = "";
  const url = await site((req, res) => ((asked = req.url!), res.end(JSON.stringify({ results: [{ title: "A", url: "https://a.org", content: "about\n a" }, { title: "B", url: "https://b.org" }] }))));
  const search = webSearchTool(`${url}/search?q=%s&format=json`);
  assert.match(await search.run({ query: "node & ts" }, null as any, never), /1\. A\n {3}https:\/\/a\.org\n {3}about a\n2\. B/);
  assert.equal(asked, "/search?q=node%20%26%20ts&format=json");
  await assert.rejects(webSearchTool(`${await site((_, res) => res.end("<html>"))}/%s`).run({ query: "x" }, null as any, never), /list of results/);
});

test("web tools are only there when web is on", async () => {
  const t = await setup([{ text: "ok" }, use("WebFetch", { url: "https://x.org" }), { text: "ok" }]);
  assert.ok(!t.agent.toolNames().some((n) => /web/i.test(n)));
  await t.send("a");
  await t.send("b");
  assert.match(lastResult(t.api.requests[2]).content, /no tool named WebFetch/);
});
