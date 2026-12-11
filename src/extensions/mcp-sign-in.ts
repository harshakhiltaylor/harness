// Signs in to MCP servers that want a person to do that in a browser (OAuth). `harness mcp login <name>` does it once;
// after that the saved sign-in is used, and renewed when it runs out.
import { spawn } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { Client, type OAuthClientProvider, StreamableHTTPClientTransport, UnauthorizedError } from "@modelcontextprotocol/client";
import { STATE_DIR } from "../config/settings.ts";

const WAIT_MS = 5 * 60_000;

type Provided<K extends keyof OAuthClientProvider> = Awaited<ReturnType<Extract<OAuthClientProvider[K], (...args: never[]) => unknown>>>;
interface Saved {
  /** The server it's for. If the address in the settings changes, the sign-in isn't sent there. */
  url: string;
  client?: Provided<"clientInformation">;
  tokens?: Provided<"tokens">;
}

const fileFor = (server: string, stateDir: string) => path.join(stateDir, "mcp-sign-in", `${server}.json`);

class SignIn implements OAuthClientProvider {
  redirectUrl: string;
  private file: string;
  private saved: Saved;
  private verifier = "";
  private expected = "";
  private open: ((url: URL) => void) | null;

  /** @param open shows the sign-in page. Without it, only a saved sign-in is used. */
  constructor(server: string, url: string, stateDir: string, redirectUrl = "http://127.0.0.1/callback", open: ((url: URL) => void) | null = null) {
    this.file = fileFor(server, stateDir);
    this.redirectUrl = redirectUrl;
    this.open = open;
    this.saved = { url };
    if (open) return; // a new sign-in starts from nothing
    try {
      const found = JSON.parse(fs.readFileSync(this.file, "utf8")) as Saved;
      if (found.url === url) this.saved = found;
    } catch {} // never signed in
  }

  get clientMetadata() {
    return { client_name: "harness", redirect_uris: [this.redirectUrl], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" };
  }

  get signedIn(): boolean {
    return this.saved.tokens !== undefined;
  }

  state(): string {
    return (this.expected = randomBytes(24).toString("base64url"));
  }

  /** Whether an answer belongs to the page we opened, rather than to one somebody else sent the browser to. */
  isOurs(state: string | null): boolean {
    const [a, b] = [Buffer.from(state ?? ""), Buffer.from(this.expected)];
    return b.length > 0 && a.length === b.length && timingSafeEqual(a, b);
  }

  clientInformation = () => this.saved.client;
  saveClientInformation = (client: NonNullable<Saved["client"]>) => this.save({ client });
  tokens = () => this.saved.tokens;
  saveTokens = (tokens: NonNullable<Saved["tokens"]>) => this.save({ tokens });
  saveCodeVerifier = (verifier: string) => void (this.verifier = verifier);
  codeVerifier = () => this.verifier;

  redirectToAuthorization(url: URL) {
    if (!this.open) throw new UnauthorizedError("you need to sign in");
    // It comes from the server, and is handed to a program that opens anything.
    if (url.protocol !== "https:" && !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) throw new Error("its sign-in page isn't encrypted");
    this.open(url);
  }

  invalidateCredentials(scope: string) {
    if (scope === "all" || scope === "client") delete this.saved.client;
    if (scope === "all" || scope === "tokens") delete this.saved.tokens;
    this.save({});
  }

  private save(more: Partial<Saved>) {
    Object.assign(this.saved, more);
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(this.file, JSON.stringify(this.saved), { mode: 0o600 });
  }
}

/** The saved sign-in for a server, for connecting. Undefined if there is none. */
export function savedSignIn(server: string, url: string, stateDir = STATE_DIR): OAuthClientProvider | undefined {
  const s = new SignIn(server, url, stateDir);
  return s.signedIn ? s : undefined;
}

export function signOut(server: string, stateDir = STATE_DIR): boolean {
  const file = fileFor(server, stateDir);
  const was = fs.existsSync(file);
  fs.rmSync(file, { force: true });
  return was;
}

const openInBrowser = (url: URL) => void spawn("/usr/bin/open", [url.href], { stdio: "ignore", detached: true }).on("error", () => {}).unref();

/** Opens the server's sign-in page and waits for the answer. */
export async function signIn(server: string, url: string, opts: { stateDir?: string; say(text: string): void; open?(url: URL): void; waitMs?: number }): Promise<void> {
  let provider: SignIn;
  let answered: (params: URLSearchParams) => void;
  const answer = new Promise<URLSearchParams>((resolve) => (answered = resolve));
  const listener = http.createServer((req, res) => {
    const asked = new URL(req.url ?? "/", "http://127.0.0.1");
    const ours = asked.pathname === "/callback" && provider.isOurs(asked.searchParams.get("state"));
    res.writeHead(ours ? 200 : 404, { "content-type": "text/plain; charset=utf-8", connection: "close" });
    res.end(ours ? "You can close this page and go back to the terminal." : "Not found");
    if (ours) answered(asked.searchParams);
  });
  await new Promise<void>((resolve, reject) => listener.once("error", reject).listen(0, "127.0.0.1", resolve));
  let timer: NodeJS.Timeout | undefined;
  const connect = async () => {
    const transport = new StreamableHTTPClientTransport(new URL(url), { authProvider: provider });
    const client = new Client({ name: "harness", version: "0.1.0" });
    try {
      await client.connect(transport, { timeout: 30_000 });
      return null;
    } catch (err) {
      if (err instanceof UnauthorizedError) return transport;
      throw err;
    } finally {
      await client.close().catch(() => {});
    }
  };
  try {
    provider = new SignIn(server, url, opts.stateDir ?? STATE_DIR, `http://127.0.0.1:${(listener.address() as AddressInfo).port}/callback`, (page) => {
      opts.say(`Sign in to ${server} in your browser. If it doesn't open, go to:\n${page.href}`);
      (opts.open ?? openInBrowser)(page);
    });
    const waiting = await connect();
    if (!waiting) {
      if (!provider.signedIn) throw new Error("this server doesn't ask for a sign-in");
      return;
    }
    const params = await Promise.race([answer, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("nobody signed in")), opts.waitMs ?? WAIT_MS);
    })]);
    if (!params.get("code")) throw new Error(`the sign-in was refused${/^[\w-]{1,60}$/.test(params.get("error") ?? "") ? ` (${params.get("error")})` : ""}`);
    await waiting.finishAuth(params);
    if (await connect()) throw new Error("the server didn't accept the sign-in");
  } finally {
    clearTimeout(timer);
    listener.close();
    listener.closeAllConnections();
  }
}
