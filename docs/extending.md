# Extending it

Your own additions go in `~/.harness`. A project can bring its own in `.harness` or `.claude`. If names clash, yours win.

## Instructions

`AGENTS.md` in a project (or `CLAUDE.md`) tells the model how to work there: how to build and test, and conventions it can't guess. `/init` writes one. `~/.harness/AGENTS.md` is for every project.

- A line with only `@docs/style.md` pulls in that file. It has to be in the project, and can't hold credentials.
- A subfolder can have its own. The model gets it when it first reads or edits a file there.

## Skills and commands

A skill is a set of instructions for one kind of task. The model sees its name and description, and loads the rest when it needs it.

`~/.harness/skills/release-notes/SKILL.md`:

```markdown
---
name: release-notes
description: Write release notes. Use when asked to prepare a release.
---
Write release notes for $ARGUMENTS from the commits since the last tag.
Group them by what changes for users.
```

You can also start it with `/release-notes 2.1`. What you type after the name replaces `$ARGUMENTS`.

To have one that only runs when you type it, add `disable-model-invocation: true`, or put it in `commands/<name>.md` instead.

### Skills the agent writes

After a task with several steps that will come up again, after it got past errors, or after you corrected how it works, the model can offer to keep what it learned as a skill with `WriteSkill`. You see the whole skill, or the change, and approve each one. Skills are meant to hold lessons: the steps that work, and each trap with the reason for it.

They're saved in `~/.harness/skills` with `made-by: harness` in their header. The model can change or archive only those, never yours, and a skill whose name is taken isn't written. One that reads like planted instructions isn't kept, as with [notes](#memory).

When a skill the agent made isn't used for 30 days (`skillArchiveDays`), it's moved to `~/.harness/skills/.archive` when a session starts. Nothing is deleted. `/skills` lists what was put away, and `/skills restore <name>` brings one back. To keep a skill for good and stop the model from changing it, delete the `made-by` line: then it's yours.

## Agent types

A kind of [subagent](tools.md#subagents), in `~/.harness/agents/<name>.md`:

```markdown
---
description: Checks database changes. Use after editing a migration.
tools: Read, Grep, Glob
model: claude-sonnet-5-5
read-only: true
---
You check database migrations. Look for locks on large tables and for steps that can't be undone.
```

Everything but the description is optional. A type that comes with a project can't choose its model, because that decides where your code is sent.

## Output styles

How answers are written. `/style` chooses one, and `outputStyle` in the settings makes it the default.

| Style | Answers |
| --- | --- |
| `default` | The normal way |
| `concise` | As short as possible |
| `explanatory` | Explain the reasons behind the code |
| `learning` | Leave small, interesting parts for you to write |

Add your own as `~/.harness/styles/<name>.md`, with a `description` at the top. Styles in a project are ignored.

## Hooks

Your own commands, run at set moments. Each gets the details as JSON on stdin, and has 30 seconds. Exiting with anything but 0 is an objection, and what it wrote to stderr is the reason.

```json
{
  "hooks": {
    "preToolUse": [{ "command": "./check-command.sh", "tools": "Bash" }],
    "postToolUse": [{ "command": "npm run lint", "tools": "Edit|Write" }],
    "stop": ["npm test"]
  }
}
```

| Hook | Runs | If it objects |
| --- | --- | --- |
| `sessionStart` | Before the first request. What it prints is added to the conversation. | Ignored |
| `promptSubmit` | Before each request. What it prints is added. | The request isn't sent |
| `preToolUse` | Before a tool call | The call is blocked |
| `postToolUse` | After a tool call that worked | The model is told |
| `stop` | When the model is done | The model is told and goes on, at most 3 times |
| `subagentStop` | When a subagent is done | The same |
| `notify` | When the harness waits for an approval | Ignored |
| `interrupt` | When you stopped a request | Ignored |
| `sessionEnd` | When you quit | Ignored |

`tools` limits a hook to some tools. `*` stands for any text, as in `mcp__github__*`.

**Hooks run outside the sandbox with your full access.** Only your settings and plugins you installed can add them.

## MCP servers

They give the model more tools.

```json
{
  "mcpServers": {
    "files": { "command": "some-mcp-server", "args": ["--read-only"], "env": { "TOKEN": "${FILES_TOKEN}" } },
    "docs": { "url": "https://example.com/mcp", "headers": { "Authorization": "Bearer ${DOCS_TOKEN}" } }
  }
}
```

`${NAME}` is filled in from your environment. `/mcp` shows whether the servers are connected.

Some servers want you to sign in with a browser. Do that once:

```bash
harness mcp login docs     # opens the sign-in page
harness mcp logout docs
harness mcp list
```

The sign-in is kept in `~/.harness`, which the model can't read, and is only used for the address it was made for.

A server can offer **skills** too. They are named after it, as in `/docs:release`. One of yours with the same name wins, and what they say counts as [text from outside](permissions.md#text-from-outside).

Their tools ask before each use. Allow the ones you trust with a rule such as `mcp__docs__search`. It counts until there is text from outside in the conversation, which includes what these tools return. To change that for a server whose content is your own, add `"trusted": true` to it. **A server that runs as a program has your full access,** so only add ones you trust.

## Plugins

A plugin is a folder or git repository that bundles skills, commands, agent types, hooks and MCP servers. It has a `plugin.json`:

```json
{
  "name": "team",
  "description": "What our team uses",
  "hooks": { "postToolUse": [{ "command": "$PLUGIN_ROOT/format.sh", "tools": "Edit|Write" }] }
}
```

```bash
harness plugin install <folder or git address>   # shows what's in it, then asks
harness plugin list
harness plugin remove team
```

The names of its skills start with the plugin's name, as in `/team:release`.

## Memory

The model can ask to keep a short note about a project, such as a decision you made. You approve each one. Later conversations start with these notes. `/memory` shows them, and `/memory forget 2` removes one.

Longer details go under a topic, such as `deploy`. Conversations start with only the names of topics, and the model opens one when it needs it. `/memory deploy` shows it.

The notes every conversation gets are limited to 4,000 characters (`memoryLimit`). Topics don't count. When they're full, the model is shown them all and has to make room first: shorten or merge notes, remove old ones, or use a topic. This keeps them short enough to matter.

A note that reads like an order meant for later conversations isn't kept, such as one that says to ignore instructions, to keep something from you, or to send credentials somewhere. Neither is one with characters that don't show. This catches plain cases only; your approval is the real check.

With `"autoMemory": true` the model keeps notes without asking, and tells you about each. **A file in a project can talk the model into saving a bad note,** which later conversations then believe. So it's off by default, and it asks again once the conversation has used the web, an MCP server or a command with internet access, and in conversations you resume.
