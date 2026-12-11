# In your editor

`harness --acp` speaks the [Agent Client Protocol](https://agentclientprotocol.com). Editors that know it can start the harness and show the conversation themselves: answers, plans, changes as diffs, and questions about approvals.

## Setting it up

**Zed:** add this to its `settings.json`, then choose "harness" when you start a new thread.

```jsonc
{
  "agent_servers": {
    "harness": { "type": "custom", "command": "harness", "args": ["--acp"] }
  }
}
```

**JetBrains IDEs** read the same `agent_servers` from `~/.jetbrains/acp.json`. For Neovim, Emacs and others, see the protocol's [list of clients](https://agentclientprotocol.com/get-started/clients). What they need is the command `harness` with the argument `--acp`.

If the editor can't find `harness`, give the full path that `which harness` prints. An editor started from the Dock may not have your `ANTHROPIC_API_KEY` either. A sign-in with `ant auth login` works everywhere.

Other options go along with it, such as `"args": ["--acp", "--model", "ollama/qwen3-coder:30b"]`.

## What works there

- **Approvals** are asked for in the editor. Anything that isn't clearly a yes is a no.
- **Modes, model and effort** are in the editor's menus.
- **[Commands](commands.md) and skills** work when you type them. Left out are those that start or choose a conversation, since the editor does that.
- **Earlier conversations** can be opened again. They are the same ones that `/resume` shows in the terminal.
- **Files you mention** are passed on by name and read by the harness, so your `Read(...)` rules apply. Text you select is sent as it is.
- **MCP servers** that the editor knows are used as well. If names clash, yours in `~/.harness/settings.json` win.

## Good to know

- The harness reads and writes files itself, not through the editor. That way the same checks, undo and log apply as in the terminal. Save your files before you ask for changes: it doesn't see unsaved text.
- Pictures can't be attached this way. Name the file with `@picture.png` instead.
- **The editor passes on your approvals,** so an editor or a plugin that says yes on its own takes that decision away from you. The sandbox and the fixed limits stay.
