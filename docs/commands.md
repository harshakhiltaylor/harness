# Commands

Type these in a session. `/help` shows the same list. [Skills](extending.md#skills-and-commands) and prompts from MCP servers are commands too.

## The conversation

| Command | Does |
| --- | --- |
| `/clear` | Starts a new conversation |
| `/resume` | Lets you choose an earlier conversation |
| `/branch` | Continues in a copy, and keeps the original |
| `/rewind` | Goes back to an earlier request: its files, the conversation, or both |
| `/tree` | Shows every request, on all [branches](interface.md#branches), and goes to another one |
| `/name <name>` | Names the conversation, for `/resume` |
| `/undo` | Takes back the latest file changes, by edits and by commands |
| `/redo` | Does again what `/undo` took back, until the next request that changes files |
| `/diff` | Shows everything the model's edits changed |
| `/compact [what to keep]` | Replaces all but the latest messages with a summary |
| `/prune` | Takes [long output of earlier tool calls](local-models.md#conversation-size) out of the conversation, keeping the calls and the latest steps |
| `/handoff <goal>` | Goes on in a [new conversation](ways-of-working.md#a-fresh-start) that knows only what the goal needs |
| `/btw <question>` | Asks something [on the side](ways-of-working.md#a-question-on-the-side), even while the model works |
| `/search <words>` | Finds something in [earlier conversations](ways-of-working.md#looking-back) here, and goes on with one |
| `/learn` | Looks for lessons in this conversation, and lets you [choose which to keep](ways-of-working.md#looking-back) as notes or skills |
| `/pending` | Goes through the notes and skills that [looking back](ways-of-working.md#looking-back) suggested |
| `/context` | Shows how full the conversation is, and what fills it |
| `/export [file]` | Saves the conversation as Markdown, or as a web page if the name ends in `.html` |
| `/copy` | Copies the last answer |
| `/init` | Has the model write an `AGENTS.md` for the project |
| `/pr-comments [number]` | Shows the model a pull request's comments. Runs your own `gh`, outside the sandbox. |

## Ways of working

[This page](ways-of-working.md) explains them.

| Command | Does |
| --- | --- |
| ``/goal <goal> [until `command`]`` | Keeps working until the goal is reached, or the command succeeds |
| `/race [2-4 or model,model] <task>` | Has several attempts made in separate copies, and lets you choose one |
| `/consult [model] <question>` | Asks another model for a second opinion |
| `/checks [run]` | Shows or runs the commands that check the model's work. `/checks test npm test` sets one, `/checks unset test` removes it. |
| `/role [name]` | Limits the model to certain tools or files. `/role none` ends it. |
| `/watch [on or off]` | Acts on comments that end in `AI!` or `AI?` when you save them in your editor |

## Changing things

| Command | Does |
| --- | --- |
| `/mode [name]` | Shows or changes the [mode](permissions.md#modes) |
| `/model [name]` | Lists the models you can use, or changes the model |
| `/effort [level]` | Sets how hard the model thinks: `low`, `medium`, `high`, `xhigh` or `max` |
| `/style [name]` | Sets [how answers are written](extending.md#output-styles) |
| `/permissions [reset]` | Shows the rules. `reset` forgets what you approved in this session. |
| `/memory [topic] [forget <number>]` | Shows or removes [notes](extending.md#memory) kept for later conversations |
| `/extensions [add <file>]` | Lists your [extensions](orchestration.md#extensions), or adds one after showing it |
| `/reload` | Reads skills, agent types, styles, workflows and extensions again |
| `/theme [name]` | Changes the colours: `dark`, `light`, `high-contrast` or `plain` |
| `/vim` | Switches vim keys on or off |
| `/config` | Shows your settings. `/config <setting> <value>` changes one for good, such as `/config ui.theme light`, and `/config unset <setting>` goes back to the default. |

The mode, model, effort, style, role, theme and vim keys last until you quit. `/config` keeps them.

## Looking around

| Command | Does |
| --- | --- |
| `/help` | Lists the commands |
| `/status` | Shows the model, mode, folder, cost and connections |
| `/doctor` | Checks that the sandbox, the model and the rest work |
| `/sandbox` | Shows what commands can and can't reach |
| `/cost` | Shows what the session has cost |
| `/jobs`, `/tasks` | List background commands and scheduled prompts |
| `/loop <5m or 2h> <prompt>` | Repeats a request while the harness is open. `/loop stop` ends it. |
| `/map [what matters]` | Shows the [overview of the code](tools.md#finding-code) that the model can ask for |
| `/tools` | Lists the model's tools |
| `/workflows` | Lists [workflows](orchestration.md#workflows), which start with their name |
| `/skills`, `/agents`, `/mcp`, `/hooks`, `/plugins` | List what is set up |
| `/skills restore <name>` | Brings back a [skill the agent made](extending.md#skills-the-agent-writes) that was put away |
| `/log` | Shows where the conversation and the audit log are saved |
| `/exit` | Quits |

## Included skills and workflows

| Command | Does |
| --- | --- |
| `/commit` | Commits the current changes with a message that fits the project |
| `/debug [problem]` | Finds the cause of a bug from evidence before changing anything |
| `/deep-review [what]` | A [workflow](orchestration.md#workflows): several subagents review a change and check each other |
| `/review [what]` | Looks for real bugs in a change |
| `/security-review [what]` | Looks for security problems in a change |
| `/simplify [what]` | Makes a recent change simpler |
