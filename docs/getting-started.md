# Getting started

You need macOS and Node.js 24 or newer. On other systems the harness starts, but commands, searching and PDFs are off because there is no sandbox for them.

```bash
npm install
npm link        # makes the `harness` command available
```

## Choose a model

**On your computer.** Start your model server, then name the model as `server/model`:

```bash
harness --model ollama/qwen3-coder:30b
```

Nothing leaves your computer unless you pick a cloud model, and it costs nothing. See [Local models](local-models.md).

**Claude.** Sign in with `ant auth login`, or set `ANTHROPIC_API_KEY`. Usage is billed to your Anthropic Console account. A session stops at $5 unless you change `maxCostUsd`.

Claude is used if you don't name a model. To change that for good, type this in a session:

```
/config model ollama/qwen3-coder:30b
```

## A first session

```bash
cd ~/some/project
harness
```

1. Type `/doctor` to check that everything works.
2. Type `/init` to have the model write an `AGENTS.md`, which tells later sessions how the project is built and tested.
3. Ask for something, such as `explain how the tests are set up`. Reading the project doesn't need approval.
4. Ask for a change. You see the exact change and choose Yes or No.
5. Type `/diff` to see all the changes, `/undo` to take back the last ones, or `/rewind` to go back further.

For a bigger change, press Shift+Tab until the footer says `plan mode on`. The model can then only look around, and has to show you a plan first.

## Starting it

| Command | Does |
| --- | --- |
| `harness` | Starts a session in the current folder |
| `harness --continue` | Goes on with the last conversation in this folder, also [after a crash](interface.md#after-a-crash) |
| `harness --resume` | Lets you choose an earlier conversation |
| `harness --mode plan` | Starts in a [mode](permissions.md#modes) |
| `harness --model <name>` | Uses this model |
| `harness --web` | Lets the model search the web and open pages |
| `harness --allow "Bash(npm test)"` | Allows something for this session, without asking |
| `harness --fullscreen` | Uses the whole window, with its own scrolling |
| `harness --plain` | Uses a simple interface without an input box |
| `harness -p "<request>"` | Answers one request and exits; see [Scripting](scripting.md) |
| `harness plugin list` | Manages [plugins](extending.md#plugins) |

It won't start in your home folder or another folder that is too broad to work in safely.
