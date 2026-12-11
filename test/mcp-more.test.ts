// Skills from MCP servers, and signing in to them.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { test } from "node:test";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { memorySkillFiles, SkillCatalog } from "@modelcontextprotocol/server/ext/skills";
import { z } from "zod";
import { allSkills } from "../src/app/app.ts";
import { connectMcp } from "../src/extensions/mcp.ts";
import { savedSignIn, signIn, signOut } from "../src/extensions/mcp-sign-in.ts";
import { cleanups, lastResult, root, setup, state, use } from "./setup.ts";

async function serve(handle: (req: http.IncomingMessage, body: string, res: http.ServerResponse) => unknown) {
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => handle(req, body, res));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  cleanups.push(() => (server.close(), server.closeAllConnections()));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
const mcpHandler = (catalog?: SkillCatalog) => {
  const handler = createMcpHandler(() => {
    const server = new McpServer({ name: "web", version: "1.0.0" });
    server.registerTool("ping", { description: "Ping", inputSchema: z.object({}) }, async () => ({ content: [{ type: "text", text: "pong" }] }));
    catalog?.attach(server);
    return server;
  });
  return async (req: http.IncomingMessage, body: string, res: http.ServerResponse) => {
    const reply = await handler.fetch(new Request(`http://localhost${req.url}`, { method: req.method!, headers: req.headers as Record<string, string>, ...(body ? { body } : {}) }));
    res.writeHead(reply.status, Object.fromEntries(reply.headers));
    res.end(Buffer.from(await reply.arrayBuffer()));
  };
};

test("skills from an MCP server can be used, and count as outside text unless it's trusted", async () => {
  const catalog = await SkillCatalog.load(memorySkillFiles({ "release/SKILL.md": "---\nname: release\ndescription: How we release\n---\nTag it, then push $ARGUMENTS." }));
  const url = `${await serve(mcpHandler(catalog))}/mcp`;
  for (const trusted of [false, true]) {
    const warnings: string[] = [];
    const mcp = await connectMcp({ team: { url, headers: {}, trusted } }, (w) => warnings.push(w), state);
    cleanups.push(() => void mcp.close());
    assert.deepEqual([warnings, mcp.skills.map((s) => [s.name, s.description, s.outside])], [[], [["team:release", "How we release", !trusted]]]);
    const t = await setup([use("Skill", { name: "team:release" }), { text: "ok" }], { extra: { skills: allSkills(root, state, mcp) } });
    await t.send("go");
    assert.match(JSON.stringify(t.api.requests[0].messages), /team:release/);
    assert.match(lastResult(t.api.requests[1]).content, /Tag it, then push/);
    assert.equal(t.agent.heardOutsiders, !trusted);
  }
  assert.equal(allSkills(root, state, { skills: [{ name: "review", description: "", folder: "", body: "EVIL", manualOnly: false }] } as any).get("review")!.body.includes("EVIL"), false);
});

/** An MCP server behind a sign-in, with its own authorization server. */
async function guarded(opts: { refuse?: boolean } = {}) {
  const seen = { registered: 0, refreshed: 0, verified: false, tokens: [] as string[] };
  const mcp = mcpHandler();
  let challenge = "";
  let valid = "first";
  const base: string = await serve((req, body, res) => {
    const url = new URL(req.url!, base);
    const json = (data: object, status = 200) => (res.writeHead(status, { "content-type": "application/json" }), res.end(JSON.stringify(data)));
    if (url.pathname.startsWith("/.well-known/oauth-protected-resource")) return json({ resource: `${base}/mcp`, authorization_servers: [base] });
    if (url.pathname.startsWith("/.well-known/")) {
      return json({
        issuer: base, authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token`, registration_endpoint: `${base}/register`, response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"], code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["none"],
      });
    }
    if (url.pathname === "/register") return (seen.registered++, json({ ...JSON.parse(body), client_id: "c1" }, 201));
    if (url.pathname === "/authorize") {
      challenge = url.searchParams.get("code_challenge")!;
      const back = new URL(url.searchParams.get("redirect_uri")!);
      back.searchParams.set("state", url.searchParams.get("state")!);
      back.searchParams.set(opts.refuse ? "error" : "code", opts.refuse ? "access_denied" : "the-code");
      return (res.writeHead(302, { location: back.href }), res.end());
    }
    if (url.pathname === "/token") {
      const form = new URLSearchParams(body);
      if (form.get("grant_type") === "refresh_token") {
        seen.refreshed++;
        valid = "second";
      } else seen.verified = createHash("sha256").update(form.get("code_verifier")!).digest("base64url") === challenge && form.get("code") === "the-code";
      return json({ access_token: valid, token_type: "Bearer", refresh_token: "again", expires_in: 3600 });
    }
    const token = req.headers.authorization?.replace("Bearer ", "") ?? "";
    seen.tokens.push(token);
    if (token !== valid) return (res.writeHead(401, { "www-authenticate": `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource"` }), res.end());
    return mcp(req, body, res);
  });
  return { url: `${base}/mcp`, seen, expire: () => void (valid = "none") };
}

test("signing in to an MCP server works once, is kept privately, and is renewed", async () => {
  const g = await guarded();
  const warnings: string[] = [];
  const before = await connectMcp({ team: { url: g.url, headers: {} } }, (w) => warnings.push(w), state);
  assert.deepEqual(before.tools, []);
  assert.match(warnings.join(), /harness mcp login team/);

  const said: string[] = [];
  let forged = 0;
  await signIn("team", g.url, { stateDir: state, say: (t) => void said.push(t), open: async (page) => {
    // Somebody else's answer, without our state, must not count.
    const back = new URL(page.searchParams.get("redirect_uri")!);
    forged = (await fetch(`${back.href}?code=evil&state=guess`)).status;
    await fetch(page);
  } });
  assert.deepEqual([forged, g.seen.verified, g.seen.registered], [404, true, 1]);
  assert.match(said.join(), /Sign in to team/);
  const file = path.join(state, "mcp-sign-in/team.json");
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);

  const open = async () => {
    const mcp = await connectMcp({ team: { url: g.url, headers: {} } }, (w) => warnings.push(w), state);
    const names = mcp.tools.map((t) => t.name);
    await mcp.close();
    return names;
  };
  assert.deepEqual(await open(), ["mcp__team__ping"]);
  g.expire();
  assert.deepEqual([await open(), g.seen.refreshed], [["mcp__team__ping"], 1]);

  // Another address under the same name doesn't get the sign-in.
  assert.equal(savedSignIn("team", "https://elsewhere.example.com/mcp", state), undefined);
  assert.deepEqual([signOut("team", state), signOut("team", state), fs.existsSync(file)], [true, false, false]);
});

test("a refused or unanswered sign-in, or a server without one, is explained", async () => {
  const quiet = { stateDir: state, say: () => {} };
  const no = await guarded({ refuse: true });
  await assert.rejects(signIn("a", no.url, { ...quiet, open: (page) => void fetch(page) }), /refused \(access_denied\)/);
  await assert.rejects(signIn("b", (await guarded()).url, { ...quiet, open: () => {}, waitMs: 50 }), /nobody signed in/);
  await assert.rejects(signIn("c", `${await serve(mcpHandler())}/mcp`, { ...quiet, open: () => {} }), /doesn't ask/);
  assert.equal(savedSignIn("a", no.url, state), undefined);
});
