# Architecture

```
request → model → tool calls → permission check → run → results → model → … → answer
```

TypeScript, run directly by Node without a build step. Three packages are used: the Anthropic SDK, the MCP client, and zod to check input.

## Folders

```
src/
├── cli.ts           command-line options; puts the parts together
├── app/             an interactive session, conversations in editors, comments from an editor, and /doctor
├── commands/        slash commands: conversation, looking back, ways of working, settings, status
├── agent/           the loop, conversations, subagents' copies, checks, commits, races, memory, suggestions that wait, scheduling, traces
├── models/          Claude, local models, and correcting their tool calls
├── tools/
│   ├── files/       Read, Edit, Write, NotebookEdit, PDFs, undo, finding what commands changed
│   ├── search/      Glob, Grep, the map of the code, search by description
│   ├── shell/       Bash, background jobs
│   ├── code/        language servers
│   ├── web/         WebFetch, WebSearch
│   ├── user/        AskUser, Plan, Todo
│   └── agent/       Agent, Consult, Recall, Script, Skill, WriteSkill, Remember, Schedule, Answer, tools on demand
├── safety/          permission rules, reading shell commands, the sandbox, paths, secrets
├── scripts/         the sandboxed process that scripts, workflows and extensions run in
├── extensions/      skills and those the agent writes, agent types, styles, hooks, MCP servers and signing in to them, plugins, workflows, your own extensions
├── evals/           `harness eval`
├── config/          settings
└── ui/
    ├── plain.ts     the simple interface
    ├── rpc.ts       the interface for other programs
    ├── acp.ts       the interface for editors
    └── terminal/    the full interface
builtin/             skills, commands, styles, roles and workflows that come with the harness
examples/            an extension, tasks for `harness eval`, and a client for `--rpc`
test/                tests, and simulated model servers
```

## Where to start reading

1. `work` in `src/agent/agent.ts` is the whole loop: ask the model, run what it asks for, repeat.
2. `runTool` and `authorize`, in the same file, are what every tool call goes through.
3. `src/safety/permissions.ts` decides between allow, ask and deny. It has no side effects, so it's easy to test.
4. `src/safety/sandbox.ts` is the real boundary for commands.
5. `src/scripts/runner.js` runs inside the sandbox, and `src/scripts/process.ts` is the harness's side of it.
6. `src/tools/files/edit.ts` is a good example of a tool.

## One tool call

1. The input is checked against the tool's schema. Common mistakes of local models are corrected first.
2. The tool says what it would do, as an `Action`. It doesn't decide whether that's allowed.
3. `decide` applies the fixed limits, then your rules, then the mode.
4. `preToolUse` hooks can block it.
5. If it has to ask, `auto` mode may answer for you; otherwise you do.
6. The decision goes to the audit log, and the tool runs.
7. Credentials are removed from the output, and it's shortened to fit the model.

## Decisions worth knowing

- **The conversation only grows.** The system prompt and earlier messages stay the same, so the API can reuse its cache. Changes such as a new mode or style are told to the model with the next request.
- **A call and its result are saved together.** A conversation is never left with a call that has no result.
- **A conversation is a log.** Everything that happens is one line added to a file, and a conversation is rebuilt by applying the lines in order. Branches, undo after a restart and going on after a crash all follow from that. A reply is saved before its tools run, so a crash can't hide that something was started.
- **Code gets no powers of its own.** Scripts, workflows and extensions run in a sandboxed process whose only way out is asking for a tool call. Those calls take the same path as the model's, so there is one place where permissions are decided. The harness treats whatever that process sends as untrusted.
- **Commands end with the harness.** Each runs in its own process group. A small shell process holds the list of groups and a pipe to the harness. If the harness is killed by force, the pipe closes and that process stops the rest.
- **A summary replaces only the older part.** The latest steps stay word for word, along with the request and the list of changed files, because those are what summaries get wrong.
- **Models are behind one interface** (`src/models/model.ts`). The loop doesn't know which one it talks to.
- **So are the interfaces** (`src/ui/frontend.ts`). Tests use a scripted one.
- **What came from outside is remembered, not judged.** No filter reliably spots instructions hidden in a page. So the harness only records that there is text from outside, and asks a person before anything that could carry information out.
- **Rules look at text, the sandbox at behaviour.** Rules are for convenience and intent. The sandbox holds when a command isn't what it looks like.

## What it owes to others

The design follows Claude Code's public documentation. Letting the model write code that calls tools, extensions in TypeScript, choosing models by phase, keeping recent messages when summarizing, a tree of requests, and control over stdin and stdout are ideas from [Pi](https://github.com/earendil-works/pi) (MIT licence). The map of the code and requests from comments come from [Aider](https://aider.chat/docs/repomap.html), competing attempts and debugging from evidence from [Cursor](https://cursor.com/docs/configuration/worktrees), roles and search by meaning from [Roo Code](https://docs.roocode.com/features/custom-modes), handing over to a new conversation and the second opinion from Amp, and profiles from Codex. No code was copied.

Later additions follow what others have shown to work: editors through the [Agent Client Protocol](https://agentclientprotocol.com), side questions from [Claude Code](https://code.claude.com/docs/en/changelog) and [Codex](https://developers.openai.com/codex/changelog), lessons that a person approves from [Gemini CLI](https://geminicli.com/docs/changelogs/), taking back a message from [OpenCode](https://opencode.ai/changelog), and sending a model back that didn't test its work, which [LangChain](https://www.langchain.com/blog/improving-deep-agents-with-harness-engineering) measured. A [comparison of eleven harnesses](https://arxiv.org/html/2609.00006v1) pointed to several of them. The guard against text from outside goes back to the [lethal trifecta](https://simonwillison.net/2025/Jun/16/the-lethal-trifecta/).

Learning from the work follows [Hermes Agent](https://github.com/NousResearch/hermes-agent) (MIT licence): skills the agent writes and later improves, a look back every few requests, putting away skills nobody uses, and a limit on notes that makes the model choose what to keep. Here the look back saves nothing by itself: what it finds waits for you. Describing only the main tools to small models, and taking old tool output out before summarizing, follow [Pi](https://pi.dev/changelog)'s changes of 2026. No code was copied.

The main difference: Pi's extensions run with your full access, and Pi leaves isolation and approvals to you. Here that code is sandboxed and every effect is checked. The price is that extensions can do less. They say what to show, for example, and the harness draws it.

Some of these work differently here. A race runs your checks in every copy before you choose. A goal without a command is judged by a subagent that never sees the model's claims. Roles are enforced in the permission check, so that a project can add one but never loosen anything with it. Search by meaning refuses to send code to another computer.

## Adding a tool

1. Write it in the matching folder under `src/tools/`, with `tool({ ... })`. `action` tells the permission check what it does, and `preview` is what you see before approving, so it must not leave anything out.
2. Add it to `src/tools/index.ts`. If it needs something from the agent, add it in the constructor in `src/agent/agent.ts` instead.
3. Test it through `setup` in `test/setup.ts`, which connects an agent to a simulated model.
4. Add it to [Tools](tools.md). A test fails if you forget.

## Tests

```bash
npm test            # simulated model servers: free, and no model needed
npm run typecheck
```

The sandbox tests run real commands in the real sandbox, so they need macOS. `test/docs.test.ts` checks these pages against the code.
