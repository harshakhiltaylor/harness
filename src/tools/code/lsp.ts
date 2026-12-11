// Talks to language servers for type errors, definitions and references.
// They can run code from the project, such as compiler plugins, so they run in the sandbox like any command.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { z } from "zod";
import type { Settings } from "../../config/settings.ts";
import { isInside, isSecret } from "../../safety/paths.ts";
import { launch, type Launched } from "../../safety/sandbox.ts";
import { clip } from "../../safety/text.ts";
import { type Tool, tool } from "../tool.ts";

const LANGUAGES: Record<string, string> = {
  ".ts": "typescript", ".mts": "typescript", ".cts": "typescript", ".tsx": "typescriptreact",
  ".js": "javascript", ".mjs": "javascript", ".cjs": "javascript", ".jsx": "javascriptreact",
  ".py": "python", ".go": "go", ".rs": "rust", ".c": "c", ".h": "c", ".cc": "cpp", ".cpp": "cpp", ".hpp": "cpp", ".swift": "swift",
};
const FAMILY: Record<string, string[]> = {
  typescript: [".ts", ".mts", ".cts", ".tsx", ".js", ".mjs", ".cjs", ".jsx"],
  python: [".py"], go: [".go"], rust: [".rs"], clang: [".c", ".h", ".cc", ".cpp", ".hpp"], swift: [".swift"],
};
const COMMANDS: Record<string, string[][]> = {
  typescript: [["typescript-language-server", "--stdio"]],
  python: [["pyright-langserver", "--stdio"], ["basedpyright-langserver", "--stdio"], ["pylsp"]],
  go: [["gopls"]], rust: [["rust-analyzer"]], clang: [["clangd"]], swift: [["sourcekit-lsp"]],
};

function onPath(command: string, root: string): string | null {
  if (path.isAbsolute(command)) return fs.existsSync(command) ? command : null;
  const dirs = [path.join(root, "node_modules/.bin"), ...(process.env.PATH ?? "").split(":")];
  return dirs.map((d) => path.join(d, command)).find((f) => fs.existsSync(f)) ?? null;
}

/** TypeScript 7 and later have a language server built in. */
function typescriptCommand(root: string): string[] | null {
  try {
    const { version } = JSON.parse(fs.readFileSync(path.join(root, "node_modules/typescript/package.json"), "utf8"));
    return Number.parseInt(version) >= 7 ? [path.join(root, "node_modules/.bin/tsc"), "--lsp", "--stdio"] : null;
  } catch {
    return null;
  }
}

interface Position {
  line: number;
  character: number;
}
interface Location {
  uri: string;
  range: { start: Position };
}
interface Diagnostic {
  range: { start: Position };
  severity?: number;
  message: string;
  source?: string;
}

class LanguageServer {
  ready: Promise<void>;
  closed = false;
  private process: Launched;
  private buffer: Buffer = Buffer.alloc(0);
  private nextId = 1;
  private waiting = new Map<number, { resolve(v: any): void; reject(e: Error): void }>();
  private versions = new Map<string, { version: number; text: string }>();
  private published = new Map<string, Diagnostic[]>();
  private onPublish = new Set<(uri: string) => void>();
  private pullsDiagnostics = false;

  constructor(command: string[], root: string) {
    this.process = launch(command, { root, stdin: true });
    this.process.child.stdout!.on("data", (d: Buffer) => this.receive(d));
    this.process.child.stdin!.on("error", () => {});
    const stop = () => {
      this.closed = true;
      this.waiting.forEach((w) => w.reject(new Error("the language server stopped")));
      this.waiting.clear();
    };
    this.process.child.on("error", stop);
    this.process.child.on("close", stop);
    const uri = pathToFileURL(root).href;
    this.ready = this.request("initialize", {
      processId: null, rootUri: uri, workspaceFolders: [{ uri, name: path.basename(root) }],
      capabilities: {
        textDocument: { synchronization: {}, publishDiagnostics: {}, diagnostic: {}, definition: {}, references: {}, hover: { contentFormat: ["plaintext", "markdown"] }, documentSymbol: { hierarchicalDocumentSymbolSupport: true } },
        workspace: { configuration: true, workspaceFolders: true },
      },
    }, 60_000).then((r) => {
      this.pullsDiagnostics = Boolean(r.capabilities?.diagnosticProvider);
      this.send({ method: "initialized", params: {} });
    });
    this.ready.catch(() => this.kill());
  }

  kill() {
    this.closed = true;
    this.process.kill();
  }

  private send(message: object) {
    const body = JSON.stringify({ jsonrpc: "2.0", ...message });
    this.process.child.stdin!.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
  }

  request(method: string, params: unknown, timeoutMs = 30_000): Promise<any> {
    if (this.closed) return Promise.reject(new Error("the language server stopped"));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        reject(new Error("the language server took too long to answer"));
      }, timeoutMs);
      const settle = <T>(f: (v: T) => void) => (v: T) => (clearTimeout(timer), f(v));
      this.waiting.set(id, { resolve: settle(resolve), reject: settle(reject) });
      this.send({ id, method, params });
    });
  }

  private receive(data: Buffer) {
    this.buffer = Buffer.concat([this.buffer, data]);
    for (;;) {
      const end = this.buffer.indexOf("\r\n\r\n");
      const length = Number(/Content-Length: (\d+)/i.exec(this.buffer.subarray(0, Math.max(0, end)).toString())?.[1]);
      if (end < 0) return;
      if (!length || length > 50_000_000) return this.kill();
      if (this.buffer.length < end + 4 + length) return;
      const body = this.buffer.subarray(end + 4, end + 4 + length).toString("utf8");
      this.buffer = this.buffer.subarray(end + 4 + length);
      this.handle(JSON.parse(body));
    }
  }

  private handle(m: any) {
    if (m.method && m.id !== undefined) {
      // Requests from the server. It only learns that we have nothing configured.
      const result = m.method === "workspace/configuration" ? (m.params?.items ?? []).map(() => null) : null;
      this.send({ id: m.id, result });
    } else if (m.method === "textDocument/publishDiagnostics") {
      this.published.set(m.params.uri, m.params.diagnostics);
      this.onPublish.forEach((f) => f(m.params.uri));
    } else if (m.id !== undefined) {
      const w = this.waiting.get(m.id);
      this.waiting.delete(m.id);
      if (m.error) w?.reject(new Error(m.error.message));
      else w?.resolve(m.result);
    }
  }

  /** Makes sure the server sees the file as it is now. */
  open(file: string, text: string): string {
    const uri = pathToFileURL(file).href;
    const known = this.versions.get(uri);
    if (known?.text === text) return uri;
    const version = (known?.version ?? 0) + 1;
    this.versions.set(uri, { version, text });
    this.published.delete(uri);
    if (known) this.send({ method: "textDocument/didChange", params: { textDocument: { uri, version }, contentChanges: [{ text }] } });
    else this.send({ method: "textDocument/didOpen", params: { textDocument: { uri, languageId: LANGUAGES[path.extname(file)] ?? "plaintext", version, text } } });
    return uri;
  }

  async diagnostics(uri: string, timeoutMs: number): Promise<Diagnostic[]> {
    if (this.pullsDiagnostics) {
      return (await this.request("textDocument/diagnostic", { textDocument: { uri } }, timeoutMs))?.items ?? [];
    }
    // This kind of server reports on its own, often first with an empty list and then the real one.
    await new Promise<void>((resolve) => {
      let quiet: NodeJS.Timeout | undefined;
      const finish = () => {
        clearTimeout(quiet);
        clearTimeout(limit);
        this.onPublish.delete(check);
        resolve();
      };
      const limit = setTimeout(finish, timeoutMs);
      const check = (changed: string) => {
        if (changed !== uri) return;
        clearTimeout(quiet);
        quiet = setTimeout(finish, 500);
      };
      this.onPublish.add(check);
      if (this.published.has(uri)) check(uri);
    });
    const found = this.published.get(uri);
    if (!found) throw new Error("the language server didn't report in time");
    return found;
  }
}

export class LanguageServers {
  readonly root: string;
  private settings: Settings["lsp"];
  private servers = new Map<string, LanguageServer>();

  constructor(root: string, settings: Settings["lsp"]) {
    this.root = root;
    this.settings = settings;
  }

  /** The server for a file and how to start it, or null if none is installed. */
  private find(file: string): { name: string; command: string[] } | null {
    const extension = path.extname(file);
    for (const [name, s] of Object.entries(this.settings)) if (s.extensions.includes(extension)) return { name, command: s.command };
    const family = Object.keys(FAMILY).find((f) => FAMILY[f]!.includes(extension));
    if (!family) return null;
    const own = family === "typescript" ? typescriptCommand(this.root) : null;
    if (own) return { name: family, command: own };
    for (const [program, ...args] of COMMANDS[family]!) {
      const found = onPath(program!, this.root);
      if (found) return { name: family, command: [found, ...args] };
    }
    return null;
  }

  running(file: string): boolean {
    const found = this.find(file);
    const server = found && this.servers.get(found.name);
    return Boolean(server && !server.closed);
  }

  startCommand = (file: string) => this.find(file)?.command.join(" ") ?? null;

  private async server(file: string): Promise<LanguageServer> {
    const found = this.find(file);
    if (!found) throw new Error(`no language server is installed for ${path.extname(file) || "this kind of"} files`);
    let server = this.servers.get(found.name);
    if (!server || server.closed) {
      server = new LanguageServer(found.command, this.root);
      this.servers.set(found.name, server);
    }
    await server.ready;
    return server;
  }

  async errors(file: string, timeoutMs = 20_000): Promise<string[]> {
    const server = await this.server(file);
    const uri = server.open(file, fs.readFileSync(file, "utf8"));
    const found = await server.diagnostics(uri, timeoutMs);
    return found
      .filter((d) => (d.severity ?? 1) <= 2)
      .sort((a, b) => (a.severity ?? 1) - (b.severity ?? 1) || a.range.start.line - b.range.start.line)
      .map((d) => `${path.relative(this.root, file)}:${d.range.start.line + 1}: ${d.severity === 2 ? "warning: " : ""}${d.message}`);
  }

  async ask(file: string, kind: "definition" | "references" | "hover", symbol: string, line?: number): Promise<string> {
    const text = fs.readFileSync(file, "utf8");
    const position = locate(text, symbol, line);
    const server = await this.server(file);
    const uri = server.open(file, text);
    const params = { textDocument: { uri }, position, ...(kind === "references" ? { context: { includeDeclaration: true } } : {}) };
    const result = await server.request(`textDocument/${kind}`, params);
    if (kind === "hover") {
      const c = result?.contents;
      return (Array.isArray(c) ? c : [c]).map((x) => (typeof x === "string" ? x : (x?.value ?? ""))).join("\n").trim() || "Nothing known about it.";
    }
    const list: any[] = !result ? [] : Array.isArray(result) ? result : [result];
    const places = list.map((l): Location => ({ uri: l.uri ?? l.targetUri, range: l.range ?? l.targetSelectionRange }));
    return places.slice(0, 100).map((l) => this.describe(l)).join("\n") || "Nothing found.";
  }

  async symbols(file: string): Promise<string> {
    const server = await this.server(file);
    const uri = server.open(file, fs.readFileSync(file, "utf8"));
    const lines: string[] = [];
    const walk = (items: any[], depth: number) => {
      for (const s of items) {
        lines.push(`${"  ".repeat(depth)}${s.name}  line ${(s.selectionRange ?? s.location?.range).start.line + 1}`);
        walk(s.children ?? [], depth + 1);
      }
    };
    walk((await server.request("textDocument/documentSymbol", { textDocument: { uri } })) ?? [], 0);
    return lines.slice(0, 500).join("\n") || "No symbols.";
  }

  private describe({ uri, range }: Location): string {
    if (!uri.startsWith("file:")) return uri;
    const file = fileURLToPath(uri);
    const inside = isInside(this.root, file);
    let text = "";
    // The server says where; only project files are quoted, as Read would allow.
    if (inside && !isSecret(file)) text = fs.readFileSync(file, "utf8").split("\n")[range.start.line]?.trim() ?? "";
    return `${inside ? path.relative(this.root, file) : file}:${range.start.line + 1}: ${clip(text, 200)}`;
  }

  close() {
    this.servers.forEach((s) => s.kill());
    this.servers.clear();
  }
}

function locate(text: string, symbol: string, line?: number): Position {
  const lines = text.split("\n");
  const word = new RegExp(`(?<![\\w$])${symbol.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w$])`);
  const candidates = line ? [line - 1] : lines.keys();
  for (const n of candidates) {
    const at = lines[n]?.search(word) ?? -1;
    if (at >= 0) return { line: n, character: at };
  }
  throw new Error(`${symbol} isn't ${line ? `on line ${line}` : "in this file"}`);
}

export function lspTool(servers: LanguageServers, resolve: (p: string) => string): Tool {
  return tool({
    name: "Lsp",
    description:
      "Ask a language server about code: errors in a file, where a symbol is defined, what refers to it, its type (hover), " +
      "or the symbols in a file. More exact than searching text. Once one is running, errors show up after your edits by themselves.",
    schema: z.strictObject({
      action: z.enum(["errors", "definition", "references", "hover", "symbols"]),
      path: z.string(),
      symbol: z.string().optional().describe("For definition, references and hover: the name to look up"),
      line: z.number().int().min(1).optional().describe("A line where the symbol appears. Defaults to its first use in the file"),
    }),
    action(i) {
      const command = servers.running(resolve(i.path)) ? null : servers.startCommand(resolve(i.path));
      const read = { kind: "read" as const, path: i.path };
      return command ? [read, { kind: "bash", command, network: "none" }] : read;
    },
    preview: (i) => `${i.action} ${i.symbol ? `${i.symbol} in ` : ""}${i.path}${servers.running(resolve(i.path)) ? "" : `\n(starts: ${servers.startCommand(resolve(i.path)) ?? "nothing"})`}`,
    async run(i, ws) {
      const file = ws.resolve(i.path);
      ws.load(file);
      if (i.action === "errors") return (await servers.errors(file)).slice(0, 100).join("\n") || "No errors.";
      if (i.action === "symbols") return servers.symbols(file);
      if (!i.symbol) throw new Error("symbol is missing");
      return servers.ask(file, i.action, i.symbol, i.line);
    },
  });
}
