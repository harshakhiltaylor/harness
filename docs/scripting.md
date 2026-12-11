# Scripting

`-p` answers one request and exits. The answer goes to stdout and everything else to stderr. The exit code is 0 only if the request succeeded.

```bash
harness -p "explain src/"
git diff | harness -p "review this"
```

Piped text is added to the request.

Nobody is there to approve anything, so whatever would ask is refused. Allow what the task needs, and nothing more:

```bash
harness -p "fix the failing test" --mode acceptEdits --allow "Bash(npm test *)"
```

A [workflow](orchestration.md#workflows) can be started the same way: `harness -p "/deep-review"`.

## JSON output

`--output json` prints one result:

```json
{ "type": "result", "ok": true, "answer": "...", "notices": [], "costUsd": 0.012, "contextTokens": 8123, "model": "claude-opus-5-5" }
```

`--output stream-json` prints every event on its own line, and the same result at the end. The events are `text`, `progress`, `notice`, `todos`, `tool_start` and `tool_end`.

## Answers that fit a schema

`--json-schema` takes a JSON Schema, or a file that holds one. Its top level has to be an object.

```bash
harness -p "which files have no tests?" --json-schema '{
  "type": "object",
  "properties": { "files": { "type": "array", "items": { "type": "string" } } },
  "required": ["files"]
}'
```

Only the data is printed. With `--output json` it is under `data`. An answer that doesn't fit is sent back to the model to correct. If there still isn't one that fits, the exit code is 1.

## Control by another program

`harness --rpc` is for bots and your own interfaces. Editors have [a protocol of their own](editors.md). It reads commands from stdin and writes events to stdout, one JSON object a line. Closing stdin quits.

| Send | Does |
| --- | --- |
| `{"type": "prompt", "text": "..."}` | Sends a request. It's never taken for a command. While the model works, it gets the text with its next results. |
| `{"type": "command", "text": "/diff"}` | Runs a [command](commands.md) |
| `{"type": "interrupt"}` | Stops the model |
| `{"type": "answer", "id": 1, "value": "yes"}` | Answers a question. A `note` can say why. |
| `{"type": "status"}` | Asks for the mode, model, cost and so on |

| Event | Means |
| --- | --- |
| `ready` | Started |
| `idle` | Waiting for a request. Holds the status. |
| `working` | The model started |
| `text`, `progress`, `notice`, `todos`, `tool_start`, `tool_end` | The same as with `stream-json` |
| `output` | What a command printed |
| `ask` | A tool needs approval. Answer `yes`, `no`, or `always` if `canAlways` is true. Anything else is a no. |
| `choose` | The model asks something. Answer with the number of an option, starting at 0, with a text, or with `null`. |
| `pick` | A command asks. Answer with a number or `null`. |
| `question_closed` | The question with this `id` no longer needs an answer |
| `extensions` | What [extensions show](orchestration.md#showing-something) changed. Holds all of it, not cleaned. |
| `status`, `error` | The answer to `status`; a message that couldn't be used |

The harness waits until a question is answered. `examples/rpc/client.mjs` is a small client that lets the model look but not change anything.

**The program on the other side makes the decisions.** If it says yes to everything, only the sandbox and the fixed limits are left. Texts in events come from the model and from files, so clean them before you show them in a terminal or a web page.

## Earlier conversations

`harness sessions` lists the conversations in this folder. `harness sessions --json` gives their ids, titles, times and files.

## Traces

With `traces` set, every request is reported as an [OpenTelemetry](https://opentelemetry.io/docs/specs/semconv/gen-ai/) trace, for tools such as Jaeger, Grafana or Langfuse:

```json
{ "traces": "http://localhost:4318" }
```

Each request, model call and tool call becomes a span, with subagents under the request that started them. They hold names, times, sizes, costs and who approved a call. What was said and what is in your files is never sent. If nothing answers at that address, the work goes on and you're told once.
