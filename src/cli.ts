#!/usr/bin/env node
import path from "node:path";
import readline from "node:readline/promises";
import { parseArgs, styleText } from "node:util";
import { Session } from "./agent/session.ts";
import type { UI } from "./agent/types.ts";
import { ownVersion, serveAcp } from "./app/acp.ts";
import { type App, explain, toMode } from "./app/app.ts";
import { openApp } from "./app/open.ts";
import { readGoal } from "./commands/work.ts";
import { loadSettings, projectSlug, RULE, STATE_DIR } from "./config/settings.ts";
import { loadTasks, report, runAll } from "./evals/run.ts";
import { savedSignIn, signIn, signOut } from "./extensions/mcp-sign-in.ts";
import { applyPlugins, contents, install, installedPlugins, uninstall } from "./extensions/plugins.ts";
import type { Model } from "./models/model.ts";
import { openModel } from "./models/open.ts";
import { openWorkspace } from "./safety/paths.ts";
import { sandboxAvailable } from "./safety/sandbox.ts";
import { printable } from "./safety/text.ts";
import { answerTool, readSchema } from "./tools/agent/answer.ts";
import type { Frontend, Host } from "./ui/frontend.ts";
import { plainFrontend } from "./ui/plain.ts";
import { jsonEvents, rpcFrontend } from "./ui/rpc.ts";
import { tui } from "./ui/terminal/tui.ts";
import { Theme } from "./ui/theme.ts";

const USAGE = `Usage: harness [options]
       harness eval [folder] [--model <name>]... [--repeat <n>] [--output json]
       harness plugin list | install <folder or git address> | remove <name>
       harness mcp list | login <name> | logout <name>
       harness sessions [--json]

  -p, --print <prompt>   Run one request and exit. Anything that needs approval is refused.
                         Text piped in is added to the request.
  -o, --output <format>  With --print: text, json (one result) or stream-json (every event)
      --json-schema <s>  With --print: answer with JSON that fits this schema, given as JSON or a file
  -a, --allow <rule>     Allow this without asking, such as "Bash(npm test)". Can be repeated.
  -c, --continue         Continue the latest conversation in this folder
  -r, --resume           Choose an earlier conversation in this folder
  -m, --mode <mode>      default, acceptEdits, plan or auto
  -M, --model <model>    A Claude model, or a local one such as ollama/qwen3-coder:30b
  -w, --web              Let the model search the web and open pages
      --profile <name>   Use a named set of settings
      --watch            Act on comments that end in AI! or AI? when you save them in your editor
      --fullscreen       Use the whole window, with its own scrolling
      --plain            Use the simple interface
      --rpc              For other programs: commands and events as JSON, one a line
      --acp              For editors such as Zed, JetBrains IDEs and Neovim: the Agent Client Protocol
  -h, --help             Show this help`;

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      print: { type: "string", short: "p" },
      output: { type: "string", short: "o", default: "text" },
      "json-schema": { type: "string" },
      allow: { type: "string", short: "a", multiple: true, default: [] },
      continue: { type: "boolean", short: "c" },
      resume: { type: "boolean", short: "r" },
      mode: { type: "string", short: "m" },
      model: { type: "string", short: "M" },
      repeat: { type: "string" },
      web: { type: "boolean", short: "w" },
      profile: { type: "string" },
      watch: { type: "boolean" },
      fullscreen: { type: "boolean" },
      plain: { type: "boolean" },
      rpc: { type: "boolean" },
      acp: { type: "boolean" },
      json: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) return console.log(USAGE);
  if (positionals[0] === "eval") return evals(positionals.slice(1), process.argv.slice(2));
  if (positionals[0] === "plugin") return plugins(positionals.slice(1));
  if (positionals[0] === "mcp") return servers(positionals.slice(1));
  if (positionals[0] === "sessions" && positionals.length === 1) return sessions(values.json ?? false);
  if (values.json) throw new Error("--json goes with: harness sessions");
  if (positionals.length) throw new Error(`Unexpected "${positionals[0]}".\n\n${USAGE}`);
  if (!["text", "json", "stream-json"].includes(values.output)) throw new Error("--output takes text, json or stream-json.");

  const settingsFor = (folder: string) => {
    const root = openWorkspace(folder);
    const settings = loadSettings(root, STATE_DIR, values.profile);
    applyPlugins(settings);
    if (values.mode) settings.mode = toMode(values.mode);
    if (values.web) settings.web = true;
    if (values.model) settings.model = values.model;
    if (values.fullscreen) settings.ui.fullscreen = true;
    for (const rule of values.allow) {
      if (!RULE.test(rule) || rule === "mcp__*") throw new Error(`"${rule}" isn't a rule. Rules look like Bash(npm test *).`);
      settings.permissions.allow.push(rule);
    }
    return { root, settings };
  };
  if (values.acp) {
    if (values.rpc || values.print !== undefined) throw new Error("Use one of --acp, --rpc and --print.");
    for (const name of ["SIGTERM", "SIGHUP"] as const) process.on(name, () => process.exit(1));
    await serveAcp(process.stdin, (line) => void process.stdout.write(`${line}\n`), { version: ownVersion(), settingsFor, open: openApp });
    process.exit();
  }
  const { root, settings } = settingsFor(process.cwd());
  const interactive = values.print === undefined;
  if (interactive && values["json-schema"]) throw new Error("--json-schema needs --print.");
  const answer = values["json-schema"] ? answerTool(readSchema(values["json-schema"])) : null;
  if (values.rpc && !interactive) throw new Error("Use either --rpc or --print.");
  if (interactive && !values.rpc && !process.stdin.isTTY) throw new Error("No terminal to ask for approvals in. Use --print.");
  const previous = values.continue ? Session.latest(root) : null;
  if (values.continue && !previous) throw new Error("There is no earlier conversation in this folder.");

  const simple = values.plain || !process.stdout.isTTY || process.env.TERM === "dumb";
  const { app, problems } = await openApp(root, settings, {
    session: previous, extraTools: answer ? [answer.tool] : [],
    makeFrontend(host: Host): Frontend {
      if (values.rpc) return rpcFrontend(host, process.stdin, (line) => void process.stdout.write(`${line}\n`));
      const theme = new Theme(settings.ui.theme);
      if (!interactive || simple) return plainFrontend({ interactive, host, theme });
      return tui({ host, theme, settings: settings.ui, historyFile: path.join(STATE_DIR, "history", `${projectSlug(root)}.jsonl`) });
    },
  });
  const { model } = app.parts;
  // Whatever happens, give the terminal back in working order.
  process.on("exit", () => app.front.close());
  for (const name of ["SIGTERM", "SIGHUP"] as const) process.on(name, () => process.exit(1));
  process.on("uncaughtException", (err) => {
    app.front.close();
    console.error(err);
    process.exit(1);
  });
  problems.forEach((p) => app.front.ui.info(p));

  if (!interactive) {
    process.exitCode = (await printOnce(app, values.print!, values.output, model, answer)) ? 0 : 1;
    await app.close();
    process.exit(); // also stops background jobs
  }

  app.front.welcome({ model: model.name, folder: root, notes: previous ? ["Continuing the latest conversation."] : [] });
  if (!sandboxAvailable()) app.front.ui.info("No OS sandbox on this system: Bash and Grep are disabled.");
  await app.check(model);
  if (values.watch) await app.command("/watch on");
  if (values.resume) await app.resume();
  else await app.offerToGoOn();
  await app.loop();
  await app.close();
  process.exit(); // also stops background jobs
}

/** Runs every task with every model, and prints how they did. */
async function evals([folder = "evals", ...more]: string[], argv: string[]) {
  const { values } = parseArgs({
    args: argv, allowPositionals: true,
    options: { model: { type: "string", short: "M", multiple: true }, repeat: { type: "string", default: "1" }, output: { type: "string", short: "o", default: "text" } },
  });
  const repeat = Number(values.repeat);
  if (more.length || !Number.isInteger(repeat) || repeat < 1 || repeat > 50) throw new Error(USAGE);
  const settings = loadSettings(process.cwd());
  const tasks = loadTasks(path.resolve(folder));
  const models = (values.model ?? [settings.model]).map((name) => openModel(name, { ...settings, web: false }));
  const stop = new AbortController();
  process.once("SIGINT", () => stop.abort());
  const outcomes = await runAll(tasks, models, {
    repeat, settings, signal: stop.signal,
    done: (o, n, of) => console.error(printable(`${n}/${of}  ${o.passed ? "passed" : "failed"}  ${o.task}  ${o.model}  ${o.steps} steps, ${o.seconds}s${o.problem ? `\n${o.problem.replace(/^/gm, "    ")}` : ""}`)),
  });
  console.log(values.output === "json" ? JSON.stringify(outcomes, null, 2) : `\n${printable(report(outcomes))}`);
  process.exit(outcomes.length && outcomes.every((o) => o.passed) ? 0 : 1);
}

async function printOnce(app: App, prompt: string, format: string, model: Model, structured: ReturnType<typeof answerTool> | null): Promise<boolean> {
  const piped = process.stdin.isTTY ? "" : await readPiped();
  if (piped.trim()) prompt += `\n\n<input>\n${piped}\n</input>`;
  const notices: string[] = [];
  if (format !== "text") {
    const event = (type: string, data: object) => format === "stream-json" && console.log(JSON.stringify({ type, ...data }));
    app.setOutput({ ...jsonEvents(event), info: (message) => (notices.push(message), event("notice", { message })) });
  } else if (structured) app.setOutput({ text() {} }); // only the JSON belongs in the output
  let answer = "";
  // A workflow can be run by name here too, and a goal pursued.
  const [, name = "", argument = ""] = /^\/(\S+)\s*([\s\S]*)$/.exec(prompt) ?? [];
  if (app.parts.workflows?.has(name)) answer = (await app.check(model)) ? ((await app.workflow(name, argument)) ?? "") : "";
  const aim = name === "goal" && !structured ? readGoal(argument) : null;
  const ok = aim ? (await app.check(model)) && (await app.run(async (signal) => {
    if (await app.agent.pursue(aim.goal, aim.command, signal)) answer = app.agent.lastAnswer() || "Done.";
  })) : app.parts.workflows?.has(name) ? answer !== "" : (await app.check(model)) && (await app.run(async (signal) => {
    answer = await app.agent.send(structured ? `${prompt}\n\n[harness] ${structured.request}` : prompt, signal);
    for (let i = 0; structured && !structured.given() && !signal.aborted && i < 2; i++) answer = await app.agent.send(`[harness] ${structured.request}`, signal);
  }));
  const data = structured?.given();
  const done = ok && (structured ? data !== undefined : answer !== "");
  if (structured && !done) app.front.ui.info("The model gave no answer that fits the schema.");
  if (format !== "text") {
    const { costUsd, contextTokens } = app.status();
    console.log(JSON.stringify({ type: "result", ok: done, answer, ...(data ? { data: data.value } : {}), notices, costUsd, contextTokens, model: model.name }));
  } else if (data) console.log(JSON.stringify(data.value, null, 2));
  return done;
}

/** Everything piped in. Some programs leave the pipe open without sending anything, so that isn't waited for. */
function readPiped(): Promise<string> {
  return new Promise((resolve, reject) => {
    let text = "";
    const timer = setTimeout(() => {
      process.stdin.pause();
      resolve("");
    }, 3000);
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      clearTimeout(timer);
      text += chunk;
    });
    process.stdin.on("end", () => {
      clearTimeout(timer);
      resolve(text);
    });
    process.stdin.on("error", reject);
  });
}

/** Earlier conversations in this folder. */
function sessions(json: boolean) {
  const list = Session.list(openWorkspace(process.cwd()));
  if (json) return console.log(JSON.stringify(list.map(({ id, title, when, file }) => ({ id, title, updated: when.toISOString(), file })), null, 2));
  console.log(list.map((s) => printable(`${s.when.toLocaleString()}  ${s.title.replace(/\s+/g, " ").slice(0, 100)}`)).join("\n") || "There are no conversations in this folder.");
}

async function servers([action = "list", name, ...more]: string[]) {
  const settings = loadSettings(openWorkspace(process.cwd()));
  applyPlugins(settings);
  if (action === "list" && !name) {
    const about = Object.entries(settings.mcpServers).map(([n, s]) => `${n}  ${"url" in s ? `${s.url}${savedSignIn(n, s.url) ? "  signed in" : ""}` : `program ${s.command}`}`);
    return console.log(printable(about.join("\n") || "No MCP servers in your settings."));
  }
  if (!["login", "logout"].includes(action) || !name || more.length) throw new Error(USAGE);
  const server = Object.hasOwn(settings.mcpServers, name) ? settings.mcpServers[name] : undefined;
  if (action === "logout") return console.log(signOut(name) ? `Signed out of ${name}. To end the access itself, use the site of the server.` : `You weren't signed in to ${name}.`);
  if (!server) throw new Error(`There is no MCP server "${name}" in your settings.`);
  if (!("url" in server)) throw new Error(`${name} is a program on this computer, so there is nothing to sign in to.`);
  await signIn(name, server.url, { say: (text) => console.log(printable(text)) });
  console.log(`Signed in to ${name}.`);
}

async function plugins([action, target]: string[]) {
  if (action === "list" || !action) {
    const list = installedPlugins();
    return console.log(list.map((p) => printable([`${p.manifest.name}  ${p.manifest.description}`, ...contents(p.dir, p.manifest).map((l) => `  ${l}`)].join("\n"))).join("\n") || "No plugins installed.");
  }
  if (!target) throw new Error(USAGE);
  if (action === "remove") {
    uninstall(target);
    return console.log(`Removed ${target}.`);
  }
  if (action !== "install") throw new Error(USAGE);
  const done = await install(target, async (manifest, inside) => {
    console.log(printable(`${manifest.name}  ${manifest.description}\n${inside.map((l) => `  ${l}`).join("\n")}`));
    if (Object.keys(manifest.hooks).length || Object.keys(manifest.mcpServers).length) {
      console.log(styleText("yellow", "Its hooks and MCP programs will run with your full access, outside the sandbox."));
    }
    if (!process.stdin.isTTY) throw new Error("Run this in a terminal, so you can confirm it.");
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const reply = await rl.question("Install it? [y/n] ");
    rl.close();
    return /^y(es)?$/i.test(reply.trim());
  });
  console.log(done ? `Installed ${done.name}. It takes effect the next time you start the harness.` : "Not installed.");
}

main().catch((err) => {
  console.error(styleText("red", explain(err)));
  process.exit(1);
});
