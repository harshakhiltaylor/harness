# Permissions and safety

Two things protect you, and they are independent of each other. **Permission rules** decide whether a tool call runs, asks or is refused. **The sandbox** is enforced by the operating system and limits what a command can do once it runs.

## Modes

Switch with Shift+Tab, `/mode` or `--mode`.

| Mode | Edits in the project | Commands |
| --- | --- | --- |
| `default` | Ask | Ask, apart from simple ones that only read |
| `acceptEdits` | Run | Same as `default` |
| `plan` | Refused | Only those that read |
| `auto` | Run | A second model call decides whether you need to be asked |

In `auto` mode the second call sees only your requests and the action. It can let through ordinary commands, MCP tools and web pages. The things listed under "Always ask" still ask you. It can be wrong, so with a small local model set `autoModel` to a better one or use another mode.

There is no mode that skips every check.

## Rules

```json
{
  "permissions": {
    "allow": ["Bash(npm test *)", "Edit(src/**)", "WebFetch(domain:nodejs.org)"],
    "ask": ["Bash(git commit *)"],
    "deny": ["Read(private/**)", "mcp__github__delete_*"]
  }
}
```

Deny beats ask, and ask beats allow.

| Rule | Covers |
| --- | --- |
| `Bash` | Every command |
| `Bash(npm test *)` | `npm test`, alone or followed by anything |
| `Read(docs/**)`, `Edit(src/**)` | Files whose path in the project matches. `Edit` also covers `Write`. |
| `WebFetch(domain:example.com)` | That site. In a deny or ask rule, also the sites below it. |
| `WebFetch(domain:*.example.com)` | The sites below it |
| `WebSearch` | Web searches |
| `mcp__github__*` | Every tool of one MCP server |

An allow rule has to cover every part of a command: `Bash(npm test *)` doesn't allow `npm test && other`. A deny rule applies if any part matches.

A project can have its own `.harness/settings.json`, but only with `ask` and `deny` rules. A repository you cloned can make the harness stricter and never looser. It can't add hooks, MCP servers, language servers, models or output styles.

## Always refused

- Reading or writing credentials: `.env` files, private keys, and folders such as `~/.ssh` and `~/.aws`
- Writing outside the project
- Commands that would delete the project, your home folder or a system folder

## Always ask

No rule, mode or earlier approval skips these:

- `sudo`, force pushes, `git reset --hard` and similar commands
- Commands that want internet access
- Edits to files that can make other programs run code, such as editor settings and `.envrc`
- Notes for later conversations, and scheduled prompts

## Text from outside

Web pages, MCP tools, downloads and comments on a pull request can contain instructions meant for the model. That gets dangerous when three things come together: somebody else's text, your private code, and a way to send something out. The first can't be recognized reliably, so the harness breaks up the combination. Once there is text from outside in a conversation:

- **MCP tools ask every time,** whatever your rules say or you approved earlier.
- **`WebFetch` asks again on sites you approved,** if the model put the address together itself. An address can have your code in it. One that you or a page mentioned is fine.
- **Notes ask before they're saved,** also with `autoMemory`.
- Commands with internet access ask every time anyway.

This stays with the conversation when you continue it later, and goes from a subagent to the agent that started it. Sites that a rule allows are left alone.

If all an MCP server returns is your own, such as a database on your computer, say so, and its tools follow the usual rules:

```json
{
  "mcpServers": { "db": { "command": "my-db-server", "trusted": true } }
}
```

`"outsideGuard": false` turns all of this off, apart from the notes. `/sandbox` shows how things stand.

## The sandbox

Every command the model runs is in a macOS sandbox. So are `Grep`, the PDF reader and language servers. They can't:

- use the network, unless you approved it for that command. Servers on this computer and the internet are approved separately.
- write outside the project, apart from a temporary folder
- read credentials
- change git hooks, git settings, editor settings or the harness's own files

Variables that look like credentials are taken out of the environment they get.

Not in the sandbox, and running with your full access: your own `!` commands and `/pr-comments`, [hooks](extending.md#hooks), and [MCP servers](extending.md#mcp-servers) that run as a program.

## Other protection

- **Secrets in output.** Credentials that show up in a file or in output are removed before the model or the logs see them.
- **Text that gives orders.** The model is told that files, pages and output are data. It can still be fooled, which is why the checks above don't depend on it.
- **Hidden text.** Characters that don't show are taken out of `AGENTS.md` files, and the model tells you about them. Notes and skills the model writes can't contain them.
- **Display.** Text from tools can't control your terminal or hide part of what you are approving.
- **Limits.** Steps per request, dollars per session, and a stop when the same call keeps repeating or failing.
- **Audit log.** Every call and decision is written down. `/log` shows where.

Read [Known limits](limits.md) for what this doesn't cover.
