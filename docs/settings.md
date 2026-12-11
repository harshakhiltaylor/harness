# Settings

Your settings are in `~/.harness/settings.json`. `/config` shows them with the defaults filled in, and `/config <setting> <value>` changes one. A mistake in the file stops the harness from starting, so that you never run with rules that aren't active.

Set `HARNESS_HOME` to keep settings, conversations and notes somewhere else.

```json
{
  "model": "ollama/qwen3-coder:30b",
  "contextTokens": 65536,
  "permissions": {
    "allow": ["Bash(npm test *)", "Edit(src/**)"],
    "deny": ["Read(private/**)"]
  },
  "hooks": {
    "postToolUse": [{ "command": "npm run lint", "tools": "Edit|Write" }]
  },
  "ui": { "theme": "light", "keys": { "alt+d": "/diff" } }
}
```

## Model

| Setting | Default | Meaning |
| --- | --- | --- |
| `model` | `claude-opus-5-5` | A Claude model, or `server/model` for a local one |
| `effort` | `high` | How hard the model thinks: `low`, `medium`, `high`, `xhigh`, `max` |
| `contextTokens` | `32768` | Conversation size for local models |
| `servers` | | More [local model servers](local-models.md#other-servers) |
| `planModel` | | A model [for plan mode](orchestration.md#choosing-the-model-by-the-work) |
| `escalateTo` | | A model to offer the work to when the usual one is stuck |
| `autoModel` | the model in use | The model that checks actions in `auto` mode |
| `parallel` | 4 for Claude, 1 for local models | How many subagents or reads run at once, up to 8 |
| `outputStyle` | `default` | [How answers are written](extending.md#output-styles) |

## Limits

| Setting | Default | Meaning |
| --- | --- | --- |
| `maxTurns` | `50` | Steps for one request |
| `maxCostUsd` | `5` | Dollars for one session. Only Claude is counted. |
| `compactAtTokens` | `150000` | The size at which the conversation is summarized. Smaller for models that hold less. |
| `pruneOutput` | `true` | Takes [long output of earlier tool calls](local-models.md#conversation-size) out once the conversation is half that size |

## What the model may do

| Setting | Default | Meaning |
| --- | --- | --- |
| `mode` | `default` | The [mode](permissions.md#modes) to start in |
| `permissions` | | [Rules](permissions.md#rules): `allow`, `ask` and `deny` |
| `scripts` | `true` | Lets the model write [scripts](orchestration.md#scripts) that call its tools |
| `autoMemory` | `false` | Lets the model keep [notes](extending.md#memory) without asking |
| `leanTools` | `auto` | `"on"` describes only the main tools to the model, which [looks up the rest](local-models.md#conversation-size). `"auto"` does that when all of them would take more than a tenth of what the model holds |
| `memoryLimit` | `4000` | The most characters of [notes](extending.md#memory) that every conversation gets |
| `reviewEvery` | `10` | Every this many requests, [looks back](ways-of-working.md#looking-back) for notes and skills worth keeping. `0` turns it off |
| `reviewModel` | | The model for that, such as a cheaper one. Defaults to the one in use |
| `skillArchiveDays` | `30` | Puts away [skills the agent made](extending.md#skills-the-agent-writes) after this many days without use. `0` keeps them |
| `web` | `false` | Lets the model [use the web](tools.md#the-web) |
| `outsideGuard` | `true` | Asks before anything that could carry information out, once there is [text from outside](permissions.md#text-from-outside) in the conversation |
| `webSearchUrl` | | Where local models search. `%s` stands for the query. |
| `mcpServers` | | [MCP servers](extending.md#mcp-servers) |
| `hooks` | | [Hooks](extending.md#hooks) |
| `lsp` | | More language servers, such as `{ "zig": { "command": ["zls"], "extensions": [".zig"] } }` |

## Working

| Setting | Default | Meaning |
| --- | --- | --- |
| `checks` | | Commands that [check the model's work](ways-of-working.md#checks), by project folder. `*` stands for all others. `/checks` sets them. |
| `verify` | `true` | Sends the model back once if it changed code and [ran nothing afterwards](ways-of-working.md#checks) |
| `autoCommit` | `false` | [Commits](ways-of-working.md#a-commit-for-each-request) what each request changed |
| `advisor` | | A model to ask for a [second opinion](ways-of-working.md#a-second-opinion) |
| `embedModel` | | A local model for [searching by meaning](tools.md#finding-code), such as `ollama/nomic-embed-text` |
| `traces` | | Where to send [traces](scripting.md#traces), such as `http://localhost:4318` |
| `profiles` | | Named sets of settings. See below. |

```json
{
  "checks": {
    "/Users/me/shop": { "format": "npm run format", "test": "npm test", "rounds": 3 }
  }
}
```

`rounds` is how often the model may try to repair what the checks find.

## Profiles

A profile holds only what differs from your other settings. `harness --profile private` uses it for one session:

```json
{
  "model": "claude-opus-5-5",
  "profiles": {
    "private": { "model": "ollama/qwen3-coder:30b", "web": false },
    "careful": { "mode": "plan", "permissions": { "allow": [] } }
  }
}
```

Groups such as `ui` and `permissions` are combined name by name. A list replaces the one it names.

## Interface

These go under `ui`.

| Setting | Default | Meaning |
| --- | --- | --- |
| `theme` | `dark` | `dark`, `light`, `high-contrast` or `plain`. `NO_COLOR` works too. |
| `vim` | `false` | Vim keys |
| `fullscreen` | `false` | Uses the whole window |
| `notifications` | `bell` | When the harness waits for you: `off`, `bell` or `desktop` |
| `statusLine` | | A command whose output replaces the status line. It gets the details as JSON on stdin. |
| `keys` | | Your own shortcuts, from a key such as `alt+d` to a command. They win over built-in keys. |

## Where things are kept

| In `~/.harness` | Holds |
| --- | --- |
| `settings.json` | Your settings |
| `AGENTS.md` | Your instructions for every project |
| `skills/`, `commands/`, `agents/`, `styles/`, `roles/` | [What you add](extending.md) |
| `workflows/`, `extensions/` | [Code you add](orchestration.md) |
| `plugins/` | Installed plugins |
| `sessions/` | Conversations, undo data and audit logs |
| `memory/`, `history/` | Notes and typed requests, per project |
| `pending/` | Notes and skills that wait for you to decide, per project |
| `mcp-sign-in/` | Sign-ins to [MCP servers](extending.md#mcp-servers) |
| `index/` | What `embedModel` worked out about your code, per project |
