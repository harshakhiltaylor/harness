# Scripts and workflows

Most harnesses work one tool call at a time, and every result stays in the conversation. Here, code can do the routine part: the model can write it (scripts), you can (workflows), and you can add to the harness itself (extensions). All three run in the same place and follow the same rules.

## What such code can do

It runs in a process of its own, inside the macOS sandbox. It can compute, and it can ask the harness to call a tool. It can't open your files, use the network, start programs or see your environment.

So it can do only what the model could do. Each tool call goes through your rules, the mode, hooks, the approval question and the audit log, where `via` names where it came from. That is why a workflow that comes with a project is safe to load.

| Given | Does |
| --- | --- |
| `tools.Read({ path })` and so on | Calls any [tool](tools.md) with its usual input, and gives its text. Throws if it's refused or fails. |
| `agent(prompt, { type, schema, worktree })` | Starts a subagent and gives its report. `type` is `explore` unless you say otherwise. With `schema`, a JSON Schema for an object, it gives an object. |
| `parallel(items, fn)` | Runs `fn` for all items at once, and gives the results in order |
| `log(...)` | Shows a message |
| `args` | What was typed after a workflow's name |

A script may make 1000 calls, and compute for 30 seconds between them. Waiting for a tool, a subagent or your approval doesn't count. However many subagents it starts, only as many run at once as `parallel` allows.

## Scripts

With the `Script` tool the model writes a few lines instead of making many calls. To find one value in 40 files, it reads them in a script, and only the answer enters the conversation. That matters most for local models, which hold little. Turn it off with `"scripts": false`.

## Workflows

A workflow fixes the order of the steps in code, so a small model can't lose track of them. Put one in `~/.harness/workflows/<name>.js`, or in `.harness/workflows/` in a project. The first line, a comment, describes it.

```js
// Finds exported functions without a test
const files = (await tools.Glob({ pattern: "src/**/*.ts" })).split("\n");
const schema = { type: "object", properties: { missing: { type: "array", items: { type: "string" } } }, required: ["missing"] };
const results = await parallel(files, (file) => agent(`Which exported functions in ${file} does no test call?`, { schema }));
return results.flatMap((r) => r.missing).join("\n") || "All are tested.";
```

Start it with `/<name>`, or without a session: `harness -p "/<name> ..."`. The result is shown to you, and the model hears about it with your next request. `/workflows` lists them, and `/reload` picks up changes.

`/deep-review` comes with the harness. Three subagents review a change, each from its own side. Every finding then goes to another subagent that tries to prove it wrong, and only those that hold up are shown.

## Extensions

TypeScript or JavaScript that adds tools, commands and event handlers. Look at one and add it with `/extensions add <file>`, or put it in `~/.harness/extensions/` yourself. `/extensions` lists them, and `/reload` starts them again after a change.

```ts
export default function (harness) {
  harness.tool({
    name: "count_lines",
    description: "Count the lines of a file.",
    input: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
    run: async ({ path }, { tools }) => (await tools.Read({ path })).split("\n").length,
  });

  // What a command returns is shown. { prompt: "..." } is sent to the model instead.
  harness.command("standup", "sum up recent work", () => ({ prompt: "Sum up the last day of commits in three lines." }));

  // A key for one of the extension's own commands: f1 to f12, or alt+ a letter or digit.
  harness.key("f4", "/standup");

  // Any hook event. A returned text is an objection; { add: "..." } adds to the conversation where a hook's output would.
  harness.on("preToolUse", ({ tool, input }) => {
    if (tool === "Bash" && input.command.includes("--force")) return "No forced pushes here.";
  });
}
```

`examples/extensions/todo-guard.ts` has one of each. An extension can import Node's built-in modules, but no packages and no other files. Event handlers can't call tools.

### Showing something

```ts
harness.status("tests pass");                                        // in the line under the input
harness.panel(["3 tests fail:", { text: "parser", style: "error" }]); // above the input; panel([]) removes it
```

An extension says what to show, and the harness draws it. A status has up to 60 characters, a panel up to 6 lines, and at most 3 panels are visible. Styles are `good`, `warn`, `error`, `dim`, `accent` and `bold`. The extension's name is always next to it and control characters don't work, so it can't pass for the harness or change an approval question. Panels are hidden while a question is open.

Keys can only run the extension's own commands. Keys you set yourself come first, and those needed for editing can't be taken. The simple interface (`--plain`) shows none of this, and has no such keys.

`examples/extensions/test-light.ts` shows whether the tests passed, and runs them with F2.

Extensions in a project are ignored. If an event handler breaks, that counts as an objection, because it may have been there to stop something. Existing tools and commands keep their names.

For something that has to reach outside the sandbox, use a [hook](extending.md#hooks) or an [MCP server](extending.md#mcp-servers).

## Choosing the model by the work

```json
{ "model": "ollama/qwen3-coder:30b", "planModel": "claude-opus-5-5", "escalateTo": "claude-opus-5-5" }
```

- `planModel` works in plan mode. Once you approve the plan, the usual model carries it out.
- `escalateTo` is offered when the usual model gets stuck, which means the same call failed three times or was repeated eight times. You are asked first, because that model gets the whole conversation. It finishes that one request.

A local model with one of these set to Claude sends your code to Anthropic when it is used.
