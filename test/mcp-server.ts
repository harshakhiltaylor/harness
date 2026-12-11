// A small MCP server for the tests.
import { McpServer } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { z } from "zod";

const server = new McpServer({ name: "test", version: "1.0.0" });
server.registerTool("echo", { description: "Echo text", inputSchema: z.object({ text: z.string() }) }, async ({ text }) => ({
  content: [{ type: "text", text: `echo: ${text}` }],
}));
server.registerTool("env", { description: "Show variables", inputSchema: z.object({}) }, async () => ({
  content: [{ type: "text", text: `token=${process.env.GITHUB_TOKEN} given=${process.env.GIVEN}` }],
}));
server.registerResource("notes", "test://notes", { description: "Some notes" }, async (uri) => ({ contents: [{ uri: uri.href, text: "the notes" }] }));
server.registerPrompt("greet", { argsSchema: z.object({ who: z.string(), how: z.string().optional() }) }, async ({ who, how }) => ({
  messages: [{ role: "user", content: { type: "text", text: `Greet ${who} ${how ?? "plainly"}` } }],
}));
await server.connect(new StdioServerTransport());
