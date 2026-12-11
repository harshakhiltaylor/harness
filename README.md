# harness

A coding agent for the terminal, built to learn how tools like Claude Code work. It runs with Claude or with a model on your own
computer.

**What sets it apart:** you can program it, and the code you add gets no powers of its own. The model's scripts, your workflows and
your extensions run in a sandboxed process that can only ask for tool calls. Each of those goes through the same permission check
as the model's own. [How that works](docs/orchestration.md).

The design follows Claude Code's public documentation, with ideas from [other coding agents](docs/architecture.md#what-it-owes-to-others). The code is our own.

## Run it

Needs macOS and Node.js 24 or newer.

```bash
npm install
npm link                                  # makes the `harness` command available
cd ~/some/project
harness --model ollama/qwen3-coder:30b    # a model on your computer
harness                                   # the model from your settings; Claude unless you change it
harness -p "explain src/"                 # one request, then exit
```

Claude needs `ant auth login` or `ANTHROPIC_API_KEY`, and is billed to your Anthropic Console account.

Type `/doctor` in a session to check that everything works, and `/help` for the commands.

## What it does

- **Works on your code:** reads, searches and edits files, runs commands, uses language servers, reads PDFs and notebooks.
- **Asks first.** Edits and commands need your approval, and commands run in a sandbox without network access.
- **Plans, undoes, rewinds.** Plan mode changes nothing until you agree. `/rewind` goes back to any earlier request, along with the files, including those that commands changed.
- **Checks its own work.** Your formatter, linter and tests run after each change, and failures go back to the model.
- **Works until it's done.** `/goal` goes on until a command succeeds, or an independent check finds nothing missing.
- **Lets models compete.** `/race` runs several attempts in separate copies, tests each, and you choose.
- **Finds its way around.** It has a ranked map of the code, and a search by description that runs on your computer.
- **Stays within a role.** `/role tests` can change tests but not the code they test, and the harness enforces it.
- **Works in your editor:** Zed, JetBrains IDEs, Neovim and others, through the [Agent Client Protocol](docs/editors.md).
- **Breaks up prompt injection.** Once a web page or outside tool had a say, nothing that could carry your code out goes without your approval.
- **Looks back:** search earlier conversations, ask something on the side, and keep the lessons you choose.
- **Learns from the work.** It offers to keep what worked as a skill, looks back every few requests, and keeps nothing without you. Skills nobody uses are put away.
- **Fits small models.** It describes only the main tools to a model that holds little, and takes old tool output out before it has to summarize.
- **Takes requests from comments in your code,** asks another model for a second opinion, and can commit each request separately.
- **Keeps every attempt.** `/tree` switches between branches of a conversation, files included.
- **Survives a crash.** An interrupted request can be picked up where it stopped.
- **Works with local models:** Ollama, LM Studio, llama.cpp, Jan, vLLM, or any server with an OpenAI-style API.
- **Delegates** to subagents, side by side or in the background, each with its own context and, if needed, its own copy of the project.
- **Runs scripts and workflows** that call tools and subagents, so long results stay out of the conversation and steps stay in order.
- **Picks the model by the work:** one to plan, one to carry out, and a stronger one to offer when that one is stuck.
- **Measures models** on your own tasks with `harness eval`, checked by hidden tests.
- **Can be extended** with skills, agent types, output styles, hooks, TypeScript extensions, MCP servers and plugins.
- **Can be scripted,** with JSON output and answers that fit a schema, or driven by another program.

## Documentation

Start with [Getting started](docs/getting-started.md). [All pages](docs/README.md):
[interface](docs/interface.md), [ways of working](docs/ways-of-working.md), [in your editor](docs/editors.md), [commands](docs/commands.md), [tools](docs/tools.md), [permissions and safety](docs/permissions.md),
[settings](docs/settings.md), [local models](docs/local-models.md), [extending](docs/extending.md),
[scripts and workflows](docs/orchestration.md), [comparing models](docs/evals.md), [scripting](docs/scripting.md),
[architecture](docs/architecture.md), [known limits](docs/limits.md).

Read [Known limits](docs/limits.md) before you rely on it.

## Tests

```bash
npm test             # uses simulated model servers, so it costs nothing and needs no model
npm run typecheck
```
