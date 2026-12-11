// Connects to MCP servers from the user's settings and offers their tools, documents and prompts.
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { z } from "zod";
import type { Settings } from "../config/settings.ts";
import { cleanEnv } from "../safety/sandbox.ts";
import { clip } from "../safety/text.ts";
import { type Tool, tool } from "../tools/tool.ts";

export interface McpConnection {
  tools: Tool[];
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

export async function connectMcp(servers: Settings["mcpServers"], warn: (message: string) => void): Promise<McpConnection> {
  const clients = new Map<string, Client>();
  const prompts = new Map<string, string[]>();
  const status: string[] = [];
  const withResources: string[] = [];
  const found = await Promise.all(
    Object.entries(servers).map(async ([server, config]): Promise<Tool[]> => {
      const client = new Client({ name: "harness", version: "0.1.0" });
      const options = { timeout: 15_000 };
      try {
        // Programs get your normal environment without credentials. Pass the ones they need in "env".
        const transport = "url" in config
          ? new StreamableHTTPClientTransport(new URL(config.url), { requestInit: { headers: fillAll(config.headers) } })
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
        status.push(`${server}  connected, ${tools.length} tools`);
        return tools.flatMap((t) => {
          const name = `mcp__${server}__${t.name}`;
          if (!/^[a-zA-Z0-9_-]{1,64}$/.test(name)) {
            warn(`Skipped tool ${t.name} from ${server}: the name isn't usable.`);
            return [];
          }
          return [wrap(client, server, name, t)];
        });
      } catch (err) {
        status.push(`${server}  failed: ${(err as Error).message}`);
        warn(`Couldn't connect to MCP server ${server}: ${(err as Error).message}`);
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
