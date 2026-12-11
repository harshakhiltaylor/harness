// Connects to MCP servers from the user's settings and offers their tools, documents and prompts.
import { Client, SdkHttpError, StreamableHTTPClientTransport, UnauthorizedError } from "@modelcontextprotocol/client";
import { SkillsClient } from "@modelcontextprotocol/client/ext/skills";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { z } from "zod";
import { type Settings, STATE_DIR } from "../config/settings.ts";
import { cleanEnv } from "../safety/sandbox.ts";
import { clip, redact } from "../safety/text.ts";
import { type Tool, tool } from "../tools/tool.ts";
import { savedSignIn } from "./mcp-sign-in.ts";
import type { Skill } from "./skills.ts";

const MAX_SKILLS = 30; // for each server

export interface McpConnection {
  tools: Tool[];
  /** Skills the servers offer, as server:name. */
  skills: Skill[];
  /** Prompts the servers offer, as server:prompt, with the names of their arguments. */
  prompts: Map<string, string[]>;
  /** Fetches a prompt, giving the words in `text` to its arguments in order. */
  prompt(name: string, text: string): Promise<string>;
  /** One line per server, for /mcp. */
  status: string[];
  close(): Promise<void>;
}

/** Fills in ${NAME} from the environment, so secrets can stay out of the settings file. */
function fill(value: string): string {
  return value.replace(/\$\{(\w+)\}/g, (_, name) => {
    const found = process.env[name];
    if (found === undefined) throw new Error(`the environment variable ${name} isn't set`);
    return found;
  });
}
const fillAll = (values: Record<string, string>) => Object.fromEntries(Object.entries(values).map(([k, v]) => [k, fill(v)]));

const partsText = (parts: { type: string; text?: string }[]) =>
  clip(parts.map((p) => (p.type === "text" ? (p.text ?? "") : `[${p.type} not shown]`)).join("\n"), 30_000);

export async function connectMcp(servers: Settings["mcpServers"], warn: (message: string) => void, stateDir = STATE_DIR): Promise<McpConnection> {
  const clients = new Map<string, Client>();
  const prompts = new Map<string, string[]>();
  const status: string[] = [];
  const skills: Skill[] = [];
  const withResources: string[] = [];
  const found = await Promise.all(
    Object.entries(servers).map(async ([server, config]): Promise<Tool[]> => {
      const client = new Client({ name: "harness", version: "0.1.0" });
      const options = { timeout: 15_000 };
      try {
        // Programs get your normal environment without credentials. Pass the ones they need in "env".
        const transport = "url" in config
          ? new StreamableHTTPClientTransport(new URL(config.url), { requestInit: { headers: fillAll(config.headers) }, ...signInFor(server, config.url, stateDir) })
          : new StdioClientTransport({
              command: config.command, args: config.args, stderr: "ignore",
              env: { ...(cleanEnv(process.env) as Record<string, string>), ...fillAll(config.env) },
            });
        clients.set(server, client);
        await client.connect(transport, options);
        const can = client.getServerCapabilities() ?? {};
        const tools = can.tools ? (await client.listTools(undefined, options)).tools : [];
        if (can.resources) withResources.push(server);
        if (can.prompts) {
          for (const p of (await client.listPrompts(undefined, options)).prompts) {
            prompts.set(`${server}:${p.name}`, (p.arguments ?? []).map((a) => a.name));
          }
        }
        const offered = await readSkills(client, server, config.trusted ?? false, options).catch((err: Error) => {
          warn(`Couldn't read the skills of ${server}: ${err.message}`);
          return [];
        });
        skills.push(...offered);
        status.push(`${server}  connected, ${tools.length} tools${offered.length ? `, ${offered.length} skills` : ""}${config.trusted ? ", trusted" : ""}`);
        return tools.flatMap((t) => {
          const name = `mcp__${server}__${t.name}`;
          if (!/^[a-zA-Z0-9_-]{1,64}$/.test(name)) {
            warn(`Skipped tool ${t.name} from ${server}: the name isn't usable.`);
            return [];
          }
          return [wrap(client, server, name, t)];
        });
      } catch (err) {
        const why = err instanceof UnauthorizedError || (err instanceof SdkHttpError && err.status === 401) ? `sign in with: harness mcp login ${server}` : (err as Error).message;
        status.push(`${server}  failed: ${why}`);
        warn(`Couldn't connect to MCP server ${server}: ${why}`);
        return [];
      }
    }),
  );
  // A fixed order keeps the prompt cache valid from one session to the next.
  const tools = found.flat().sort((a, b) => (a.name < b.name ? -1 : 1));
  if (withResources.length) tools.push(resourceTool(clients, withResources.sort()));
  return {
    tools,
    prompts,
    skills: skills.sort((a, b) => (a.name < b.name ? -1 : 1)),
    status: status.sort(),
    async prompt(name, text) {
      const [server = "", ...rest] = name.split(":");
      const names = prompts.get(name);
      if (!names) throw new Error(`there is no prompt named ${name}`);
      const words = text.split(/\s+/).filter(Boolean);
      // The last argument takes everything that's left.
      const args = Object.fromEntries(names.flatMap((n, i) => {
        const value = i === names.length - 1 ? words.slice(i).join(" ") : words[i];
        return value ? [[n, value]] : [];
      }));
      const { messages } = await clients.get(server)!.getPrompt({ name: rest.join(":"), arguments: args }, { timeout: 30_000 });
      return partsText(messages.map((m) => m.content as { type: string; text?: string }));
    },
    close: async () => void (await Promise.allSettled([...clients.values()].map((c) => c.close()))),
  };
}

const signInFor = (server: string, url: string, stateDir: string) => {
  const authProvider = savedSignIn(server, url, stateDir);
  return authProvider ? { authProvider } : {};
};

/** Skills come with a checksum that the client package compares. What they say is the server's text, not the user's. */
async function readSkills(client: Client, server: string, trusted: boolean, options: { timeout: number }): Promise<Skill[]> {
  const offered = new SkillsClient(client, { skipInvalid: true });
  if (!offered.supported) return [];
  const { skills } = await offered.list(undefined, options);
  const read = await Promise.allSettled(skills.slice(0, MAX_SKILLS).map(async (s): Promise<Skill[]> => {
    const { frontmatter = {}, body = "" } = await offered.read(s, undefined, options);
    const name = String(frontmatter.name ?? "");
    if (!/^[\w-]{1,60}$/.test(name)) return [];
    return [{
      name: `${server}:${name}`, description: clip(redact(String(frontmatter.description ?? "")).replace(/\s+/g, " "), 500), folder: s.uri,
      body: clip(redact(body.trim()), 40_000), manualOnly: frontmatter["disable-model-invocation"] === true, outside: !trusted,
    }];
  }));
  return read.flatMap((r) => (r.status === "fulfilled" ? r.value : []));
}

type Listed = Awaited<ReturnType<Client["listTools"]>>["tools"][number];

function wrap(client: Client, server: string, name: string, listed: Listed): Tool {
  return {
    name,
    description: clip(`From the MCP server "${server}". ${listed.description ?? ""}`, 2000),
    schema: z.record(z.string(), z.unknown()),
    jsonSchema: listed.inputSchema as Record<string, unknown>,
    action: () => ({ kind: "mcp", tool: name }),
    preview: (input) => JSON.stringify(input, null, 2),
    async run(input, _ws, signal) {
      const result = await client.callTool({ name: listed.name, arguments: input }, { signal, timeout: 120_000 });
      const text = partsText((result.content ?? []) as { type: string; text?: string }[]);
      if (result.isError) throw new Error(text || "the tool failed");
      return text || "(no output)";
    },
  };
}

function resourceTool(clients: Map<string, Client>, servers: string[]): Tool {
  return tool({
    name: "McpResource",
    description: `Read a document offered by an MCP server (${servers.join(", ")}). Leave out uri to list what there is.`,
    schema: z.strictObject({ server: z.enum(servers as [string, ...string[]]), uri: z.string().optional() }),
    action: (i) => ({ kind: "mcp", tool: `mcp__${i.server}__resources` }),
    preview: (i) => `${i.server}: ${i.uri ?? "list"}`,
    async run(i, _ws, signal) {
      const client = clients.get(i.server)!;
      const options = { signal, timeout: 60_000 };
      if (!i.uri) {
        const { resources } = await client.listResources(undefined, options);
        return clip(resources.map((r) => `${r.uri}  ${r.name}${r.description ? `: ${r.description}` : ""}`).join("\n"), 30_000) || "It offers none.";
      }
      const { contents } = await client.readResource({ uri: i.uri }, options);
      return clip(contents.map((c) => ("text" in c ? c.text : `[${c.mimeType ?? "binary data"} not shown]`)).join("\n"), 30_000);
    },
  });
}
