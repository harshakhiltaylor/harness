# Tools

What the model can use. `/tools` lists what it has right now.

| Tool | Does | Asks first |
| --- | --- | --- |
| `Read` | Reads text, notebooks and PDFs. PDFs come as text, up to 20 pages at a time. | Only outside the project |
| `Edit`, `Write` | Change or create a file. The model has to have read the current version. | Yes, unless the mode or a rule allows it |
| `NotebookEdit` | Changes one cell of a Jupyter notebook | Like `Edit` |
| `Glob`, `Grep` | Find files by name, or text in files | No |
| `CodeMap` | Gives an [overview of the code](#finding-code) | No |
| `CodeSearch` | Finds code from a [description](#finding-code) | No |
| `Bash` | Runs a command in the [sandbox](permissions.md#the-sandbox) | Yes, apart from simple commands that only read |
| `Job` | Reads or stops a background command | No |
| `Lsp` | Asks a language server about errors, definitions and uses | When a server is started |
| `WebFetch` | Opens a web page. Local models only. | Once per site, and for [addresses it made up](permissions.md#text-from-outside) |
| `WebSearch` | Searches the web with your own search service. Local models only. | No |
| `Agent` | Hands a task to a subagent | No; what the subagent does is checked |
| `Consult` | Asks [another model](ways-of-working.md#a-second-opinion). Only with `advisor`. | No; it can only read |
| `Script` | Runs [code that calls other tools](orchestration.md#scripts) | No; each call it makes is checked |
| `Skill` | Loads a [skill](extending.md#skills-and-commands) | No |
| `WriteSkill` | Keeps a way of working as a [skill](extending.md#skills-the-agent-writes), or improves one the agent made | Every time |
| `Recall` | Searches [earlier conversations](ways-of-working.md#looking-back) about this project | No |
| `Todo` | Shows you its plan for longer work | No |
| `AskUser` | Asks you to choose between options | It is a question |
| `Plan` | Submits a plan in plan mode | It is a question |
| `Remember` | Keeps, replaces, removes or opens [notes](extending.md#memory) for later conversations | To keep or remove one, unless `autoMemory` is on |
| `Schedule` | Sends itself a prompt later | Every time, to add one |
| `FindTools`, `UseTool` | Look up and use tools that aren't described to the model: many MCP tools, or all but the main ones for a [small model](local-models.md#conversation-size) | Like the tool itself |
| `Answer` | Hands in an answer as data, with [`--json-schema`](scripting.md#answers-that-fit-a-schema) | No |

Tools from [MCP servers](extending.md#mcp-servers) are named `mcp__<server>__<tool>` and ask before each use. Once there is [text from outside](permissions.md#text-from-outside) in the conversation, no rule skips that.

## Finding code

`Grep` needs the exact word. Two tools help before the model knows it:

- **`CodeMap`** lists the most important definitions with file and line: those that most of the other code uses, or that fit what the model is working on. `/map` shows it to you, and `/map login` with a focus.
- **`CodeSearch`** finds passages that fit a description, such as "where are failed logins counted". It compares words, and takes names like `recordFailedLogin` apart.

Set `embedModel` to search by meaning too, so that "car" also finds "vehicle". The model has to run on this computer, because all of your code goes through it. The first search takes a while; later ones only look at what changed.

Both leave out files that git ignores, that may hold credentials, or that a `Read(...)` rule denies.

## Subagents

A subagent works on a task in its own conversation and reports back, which keeps the main conversation short. The model can ask the same one to go on later.

- `explore` can only read. `general` can also change files and run commands.
- They ask for the same approvals as the main agent, and share its spending limit, `/undo` and background jobs.
- With Claude up to four run side by side. With a local model it's one at a time, unless you set `parallel`.
- In the background, the main agent goes on working and gets the report when it's there. It doesn't finish before all reports are in, and interrupting it stops them too.
- A subagent can be asked for data that fits a JSON Schema instead of a text.
- In a git repository a subagent can work on a separate copy of the last commit. Its changes end up on a branch named `harness/...`, and your files stay as they are. Installed packages, such as `node_modules`, are linked in, and can't be changed from there.

You can add [your own types](extending.md#agent-types), and [workflows](orchestration.md#workflows) that start several in a fixed order.

## The web

Off by default, because what is searched for leaves your computer. Turn it on with `--web` or `"web": true`.

- **Claude** searches and opens pages through Anthropic's API, without asking each time. Sites you deny, or want to be asked about, are blocked there.
- **Local models** get `WebFetch`, which runs on your computer and asks once per site, and again for addresses the model put together itself. It refuses addresses on private networks, addresses that contain a credential, and redirects to another site.
- To let local models search, set `webSearchUrl` to a service that answers like [SearXNG](https://docs.searxng.org) does in its JSON format:

```json
{ "web": true, "webSearchUrl": "http://localhost:8888/search?q=%s&format=json" }
```

## Background commands

The model can start dev servers and watchers in the background. `/jobs` lists them. They stop when you quit.
