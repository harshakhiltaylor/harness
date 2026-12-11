# Comparing models

`harness eval` gives models the same tasks and checks the results by running code. Use it to find out which local model is good enough for your work, or whether a change to the settings helped.

```bash
harness eval examples/evals --model ollama/qwen3-coder:30b --model claude-sonnet-5-5 --repeat 3
```

It prints how many attempts passed for each model and each task, with steps, failed calls, time and cost. Models aren't consistent, so use `--repeat` before you believe a small difference. `--output json` gives every attempt, including why it failed. The exit code is 0 only if everything passed.

**This uses real models.** Claude is billed, and `maxCostUsd` limits the whole run.

## A task

Each folder in `evals/`, or in the folder you name, is a task:

```
fix-sum/
├── task.json
├── files/     the project the model gets
└── hidden/    added once the model is done, over its own files
```

```json
{
  "prompt": "The tests fail. Find out why and fix the code, not the tests.",
  "check": "node --test",
  "allow": ["Bash(node --test *)"]
}
```

| In `task.json` | Default | Meaning |
| --- | --- | --- |
| `prompt` | | The request |
| `check` | | A command that exits with 0 if the work is right. Runs in the sandbox. |
| `allow` | none | Commands the model may run. Edits are allowed; anything else that would ask is refused. |
| `maxTurns` | `30` | Steps |
| `minutes` | `10` | Time |

Put tests in `hidden/`. The model never sees them, and changing the visible ones doesn't help it.

Each attempt gets a new folder, which is deleted afterwards. Your notes, skills, hooks and rules aren't used, so that results can be compared.
