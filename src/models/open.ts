// Turns a model name from the settings into something the agent can talk to.
import { type ClaudeModel, isClaude, PRICES, type Settings } from "../config/settings.ts";
import { webAccess } from "../safety/permissions.ts";
import { Claude } from "./claude.ts";
import { embed, installed, isThisComputer, LocalModel, type Server } from "./local.ts";
import { type Model, ModelError } from "./model.ts";

/** Programs that run models locally, at the addresses they use by default. */
const USUAL: Settings["servers"] = {
  ollama: { url: "http://127.0.0.1:11434", api: "ollama" },
  lmstudio: { url: "http://127.0.0.1:1234/v1", api: "openai" },
  llamacpp: { url: "http://127.0.0.1:8080/v1", api: "openai" },
  jan: { url: "http://127.0.0.1:1337/v1", api: "openai" },
  vllm: { url: "http://127.0.0.1:8000/v1", api: "openai" },
};

/** OLLAMA_HOST as Ollama reads it: the scheme and port are optional, and 0.0.0.0 means this computer. */
export function ollamaUrl(value: string | undefined): string | null {
  if (!value?.trim()) return null;
  const hasScheme = /^https?:\/\//.test(value);
  const url = new URL(hasScheme ? value : `http://${value.trim()}`);
  if (url.hostname === "0.0.0.0") url.hostname = "127.0.0.1";
  if (!url.port && !hasScheme) url.port = "11434";
  return url.href.replace(/\/$/, "");
}

function servers(settings: Settings): Server[] {
  const host = ollamaUrl(process.env.OLLAMA_HOST);
  const usual = host ? { ...USUAL, ollama: { url: host, api: "ollama" as const } } : USUAL;
  return Object.entries({ ...usual, ...settings.servers }).map(([name, s]) => ({
    name,
    url: s.url,
    api: s.api,
    apiKey: s.apiKeyEnv ? process.env[s.apiKeyEnv] : undefined,
    contextTokens: s.contextTokens ?? settings.contextTokens,
  }));
}

export function openModel(name: string, settings: Settings): Model {
  if (isClaude(name)) return new Claude(name as ClaudeModel, webAccess(settings.web, settings.permissions));
  const slash = name.indexOf("/");
  const server = servers(settings).find((s) => s.name === name.slice(0, slash));
  if (slash < 1 || !server || slash === name.length - 1) {
    const example = "ollama/qwen3-coder:30b";
    throw new Error(`Unknown model "${name}". Use ${Object.keys(PRICES).join(", ")}, or a local one such as ${example}. /model lists what's installed.`);
  }
  return new LocalModel(server, name.slice(slash + 1));
}

/** The embedding model from the settings. It sees the whole project, so it has to run on this computer. */
export function openEmbedder(settings: Settings): ((texts: string[], asQuery: boolean, signal: AbortSignal) => Promise<number[][]>) | null {
  const name = settings.embedModel;
  if (!name) return null;
  const slash = name.indexOf("/");
  const server = servers(settings).find((s) => s.name === name.slice(0, slash));
  const id = name.slice(slash + 1);
  return async (texts, asQuery, signal) => {
    if (!server) throw new ModelError(`embedModel names no server: ${name}`);
    if (!isThisComputer(new URL(server.url).hostname) || /[:-]cloud$/.test(id)) throw new ModelError("embedModel has to run on this computer, because it gets all your code");
    // These want to be told which is which.
    const mark = /nomic/i.test(id) ? (asQuery ? "search_query: " : "search_document: ") : "";
    return embed(server, id, texts.map((t) => mark + t), signal);
  };
}

/** Every model that can be used right now. Asks each local server what it has, without loading anything. */
export async function listModels(settings: Settings): Promise<string[]> {
  const local = await Promise.all(
    servers(settings).map((s) => installed(s).then((ids) => ids.map((id) => `${s.name}/${id}`), () => [])),
  );
  return [...Object.keys(PRICES), ...local.flat()];
}
