// The map of the code, and searching it by words and by meaning.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { test } from "node:test";
import { loadSettings } from "../src/config/settings.ts";
import { openEmbedder } from "../src/models/open.ts";
import { drawMap, readSource } from "../src/tools/search/map.ts";
import { CodeSearch, words } from "../src/tools/search/meaning.ts";
import { cleanups, lastResult, root, setup, skip, state, use } from "./setup.ts";

const put = (name: string, text: string) => {
  fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
  fs.writeFileSync(path.join(root, name), text);
};
const never = new AbortController().signal;
const names = (file: string, text: string) => readSource(file, text).definitions.map((d) => d.name);

test("definitions are found in many languages", () => {
  assert.deepEqual(names("a.ts", "export async function go(x: A) {\nclass B extends C {\n  async run(a) {\n    if (x) {\n  constructor() {\nexport const z = 1;\n  type Block, other,\ntype T = 1;\nconst hidden = 1;"), ["go", "B", "run", "z", "T"]);
  assert.deepEqual(names("a.py", "class A(B):\n    async def go(self):\nx = 1\ndef f(): pass"), ["A", "go", "f"]);
  assert.deepEqual(names("a.go", "func (s *Server) Serve(x int) error {\nfunc main() {\ntype Conf struct {"), ["Serve", "main", "Conf"]);
  assert.deepEqual(names("a.rs", "pub(crate) async fn go<T>() {\nimpl X {\npub struct S;\nmacro_rules! m {"), ["go", "S", "m"]);
  assert.deepEqual(names("A.java", "public final class A {\n  public static List<String> all(int x) {\n  return foo(x);\n  int y = 1;"), ["A", "all"]);
  assert.deepEqual(names("a.kt", "data class P(val x: Int)\nsuspend fun load(): P {"), ["P", "load"]);
  assert.deepEqual(names("a.c", "#define MAX 3\nstatic int add(int a, int b)\nstruct node {\n  add(1, 2);\n  return add(1);"), ["MAX", "add", "node"]);
  assert.deepEqual(names("a.rb", "module M\n  def self.go!\nend"), ["M", "go!"]);
  const start = Date.now();
  for (const ext of ["ts", "java", "c", "php", "rs"]) readSource(`a.${ext}`, `${"public ".repeat(140)}x\n${"a ".repeat(490)}(\n${"(".repeat(900)}`);
  assert.ok(Date.now() - start < 500, "a strange line takes too long");
});

test("the map puts first what most code depends on, or what the focus needs, and fits its size", () => {
  const files: Record<string, string> = { "core.ts": "export function central() {\nexport function unused() {", "odd.ts": "export function lonely() {", "billing.ts": "import { invoiceTotal } from './x';\nexport function charge() {" };
  for (let i = 0; i < 30; i++) files[`user${i}.ts`] = `import { central } from "./core";\nexport function thing${i}() { central(); }`;
  const sources = new Map(Object.entries(files).map(([n, t]) => [n, readSource(n, t)]));
  assert.match(drawMap(sources, "", 5000), /^core\.ts\n {2}1: export function central\(\)\n/);
  assert.match(drawMap(sources, "fix the charge function", 5000), /^(core|billing)\.ts[\s\S]{0,160}charge/);
  const small = drawMap(sources, "", 300);
  assert.ok(small.length < 350);
  assert.match(small, /\[\d+ more files with definitions\]$/);
  assert.equal(drawMap(new Map(), "", 100), "");
});

test("the model gets the map and the search, without files it may not read", { skip }, async () => {
  execFileSync("git", ["init", "-q"], { cwd: root });
  put(".gitignore", "ignored.ts\n");
  put("src/login.ts", "// Counts failed logins and locks the account\nexport function recordFailure(user: string) {}\n");
  put("src/private/keys.ts", "export function failedLoginSecret() {}\n");
  put("ignored.ts", "export function failedIgnored() {}\n");
  put(".env", "FAILED_LOGIN=1");
  fs.symlinkSync("/etc/hosts", path.join(root, "hosts.ts"));
  const t = await setup([use("CodeMap", {}), use("CodeSearch", { query: "where are failed logins counted" }), { text: "ok" }], {
    settings: { permissions: { allow: [], ask: [], deny: ["Read(src/private/**)"] } },
  });
  await t.send("go");
  const [map, found] = [1, 2].map((i) => lastResult(t.api.requests[i]).content);
  assert.match(map, /src\/login\.ts\n {2}2: export function recordFailure\(user: string\)/);
  assert.match(found, /^src\/login\.ts:1\n {2}1: \/\/ Counts failed logins/);
  for (const text of [map, found]) assert.doesNotMatch(text, /keys\.ts|Secret|ignored|hosts|FAILED_LOGIN/);
  assert.equal(t.log.asked.length, 0);
});

test("names are taken apart for the search", () => {
  assert.deepEqual(words("parseUserInputs HTTPServer snake_case kebab-case class a"), ["parse", "user", "input", "parseuserinput", "http", "server", "httpserver", "snake", "case", "kebab", "case", "class"]);
});

/** Answers like a model would, for texts about cars or about money. */
async function embedder(reply?: (body: any) => unknown) {
  const asked: any[] = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      const body = JSON.parse(raw);
      asked.push({ url: req.url, ...body });
      res.end(JSON.stringify(reply ? reply(body) : { embeddings: body.input.map((t: string) => (/car|vehicle|engine/i.test(t) ? [1, 0.1] : [0.1, 1])) }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  cleanups.push(() => server.close());
  return { asked, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}
const withModel = (url: string, name = "mock/nomic-embed") => openEmbedder({ ...loadSettings(root, state), embedModel: name, servers: { mock: { url, api: "ollama" } } });

test("an embedding model finds what shares no words, and sees each passage only once", async () => {
  put("motor.ts", "export const engine = 'v8';\n");
  put("tax.ts", "export const rate = 0.19;\n");
  put("key.ts", `export const k = "sk-${"a1B2".repeat(10)}";\n`);
  const { asked, url } = await embedder();
  const find = (query: string) => new CodeSearch(root, state, "mock/nomic-embed", withModel(url)).find(query, () => true, never, () => {});
  assert.match(await find("automobile vehicle"), /^motor\.ts:1/);
  assert.match(asked[0].input[0], /^search_document: /);
  assert.deepEqual(asked.at(-1).input, ["search_query: automobile vehicle"]);
  assert.doesNotMatch(JSON.stringify(asked), /sk-a1B2/);
  const before = asked.length;
  put("tax.ts", "export const rate = 0.2;\n");
  await find("vehicle");
  assert.equal(asked.length, before + 2);
  assert.equal(asked[before].input.length, 1); // only the changed one
  assert.equal(fs.statSync(path.join(state, "index", fs.readdirSync(path.join(state, "index"))[0]!)).mode & 0o77, 0);
});

test("without a working embedding model, words are enough, and code never leaves this computer", async () => {
  put("motor.ts", "export const engine = 'v8';\n");
  const said: string[] = [];
  const find = (embed: ReturnType<typeof withModel>) => new CodeSearch(root, state, "x", embed).find("engine", () => true, never, (t) => said.push(t));
  assert.match(await find(withModel((await embedder(() => ({ error: "no" }))).url)), /^motor\.ts/);
  assert.match(await find(withModel("http://10.0.0.1:1")), /^motor\.ts/);
  assert.match(await find(withModel("http://127.0.0.1:1", "mock/embed:cloud")), /^motor\.ts/);
  assert.match(said[0]!, /words only: .*gave no vectors/);
  assert.match(said[1]!, /has to run on this computer/);
  assert.match(said[2]!, /has to run on this computer/);
});
