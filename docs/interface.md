# The interface

```
❯ change two to 2

⏺ Read(a.txt)
  ⎿  Read 2 lines

⏺ Update(a.txt)
  ⎿  Added 1 line, removed 1 line
     2 - two
     2 + 2

⏺ Done. I changed the second line.
──────────────────────────────────────────────
❯
──────────────────────────────────────────────
  ⏸ plan mode on (shift+tab to cycle)      12% context used · ollama/qwen3-coder:30b
```

Tool output is shortened. Ctrl+O shows the whole conversation with everything in full; scroll with the arrow or page keys and leave with `q` or Esc.

What you type while the model works reaches it with its next step. Commands wait until it's done.

## Typing

| Start with | Does |
| --- | --- |
| `/` | Lists [commands](commands.md) |
| `@` | Completes a file name. The file is attached to your request. Images need a model that can see. |
| `!` | Runs a command yourself, **outside the sandbox and without asking**. The model sees the output with your next request. |
| `?` | Shows the shortcuts |

Long pasted text is shown as `[Pasted text #1 +30 lines]` and sent in full.

## Keys

| Key | Does |
| --- | --- |
| Esc, or Ctrl+C | Interrupts the model. If nothing had come yet, your message goes back into the input box. Ctrl+C twice quits. |
| Esc twice | Clears what you typed. If nothing is typed, opens `/rewind`. |
| Shift+Tab | Goes to the next [mode](permissions.md#modes) |
| Alt+Enter, or `\` and Enter | Starts a new line |
| Up, Down | Earlier requests |
| Ctrl+R | Searches earlier requests |
| Ctrl+G | Opens your own editor (`$EDITOR`) |
| Ctrl+O | Shows the full transcript |
| Ctrl+S | Sets aside what you typed, and brings it back |
| Ctrl+T | Shows or hides the to-do list |
| Alt+P | Changes the model |
| Ctrl+_ | Undoes typing |
| Ctrl+L | Redraws the screen |
| Ctrl+Z | Suspends the harness; `fg` brings it back |

Add your own under `ui.keys` in the [settings](settings.md#interface). `/vim` switches vim keys on.

## Approvals

When something needs your approval, the box shows exactly what would happen. Press a number, or use the arrow keys and Enter. Esc means no. If you type a reason instead, the model is told no, and why.

- Keys pressed in the first third of a second are ignored, so that typing ahead can't approve anything.
- For risky actions the selection starts at No, so Enter alone declines them.
- If the action is too long for the box, it is printed in full above it.
- For edits, "Yes, allow all edits during this session" switches to the `acceptEdits` mode.

## Branches

When you go back with `/rewind` and ask something else, the first attempt isn't lost. The conversation becomes a tree, and `/tree` shows it:

```
● add a cache to the parser  (2 files)
│ ○ use a Map  (1 file)
│ ○ now make it expire  (2 files)
● use an LRU list instead  (1 file, you are here)
```

Pick a request to go to the end of it. You choose whether the files change too, to what they were on that branch. So you can try two approaches, compare them, and keep one. The model can also write down what was tried on the branch you're leaving, so it doesn't repeat it.

A file that changed since is left as it is. Files that changed while a command ran are restored too, but the harness can't tell whether the command or you in an editor did that. So `/tree`, `/rewind` and `/undo` name those files and ask first. See the [limits](limits.md#safety).

## After a crash

Everything is saved as it happens. If the harness is stopped in the middle of a request, `harness --continue` or `/resume` offers to go on with it. Results that had come in are kept. For a command that was still running, the model is told that its result is unknown and that it should check before it runs it again.
