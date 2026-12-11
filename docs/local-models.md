# Local models

Name a model as `server/model`:

```bash
harness --model ollama/qwen3-coder:30b
```

`/model` lists what your running servers have. The harness never starts a server, downloads a model or loads one just to list it.

## Servers that need no setup

| Name | Program | Address |
| --- | --- | --- |
| `ollama` | Ollama | `http://127.0.0.1:11434`, or `OLLAMA_HOST` |
| `lmstudio` | LM Studio | `http://127.0.0.1:1234/v1` |
| `llamacpp` | llama.cpp server | `http://127.0.0.1:8080/v1` |
| `jan` | Jan | `http://127.0.0.1:1337/v1` |
| `vllm` | vLLM | `http://127.0.0.1:8000/v1` |

## Other servers

Anything with an OpenAI-style API works. A name from the table above changes that server's address.

```json
{
  "model": "office/my-model",
  "servers": {
    "office": { "url": "http://10.0.0.5:8000/v1", "apiKeyEnv": "OFFICE_KEY", "contextTokens": 65536 }
  }
}
```

`apiKeyEnv` is the name of an environment variable, so that the key itself stays out of the file. You are warned when a server isn't on your computer.

## Choosing a model

- **Take one that supports tools.** Others work too, with the tools described to them as text, but less reliably.
- **Larger is better here.** The work takes many steps, and small models lose the thread.

## Conversation size

`contextTokens` is how much the model can hold at once. More helps on long tasks, and needs more memory.

- **Ollama** is told to use this size, up to the model's maximum.
- **Other servers** have their size set when you start them. The harness asks the server, and assumes this number if it doesn't say.

When the conversation is nearly full, older tool output is shortened, and all but the latest steps are summarized.

Before that, once the conversation is half way to being summarized, long output of earlier tool calls is taken out for good: a file the model read, a long test run. The calls stay, with a line saying how long the output was, so the model knows what it did and can run one again. The latest five steps keep everything, and a file whose content was taken out has to be read again before it's changed. Summarizing costs a request and loses details, so this puts it off. It happens only when it frees at least 4,000 tokens, since with Claude each time costs the cache. `/prune` does it right away, and `"pruneOutput": false` turns it off.

The descriptions of all tools take about 4,000 tokens, half of what an 8K model holds. So when they'd take more than a tenth, the model is told only about the main ones: reading, editing, searching, commands, the task list, questions, plans and skills. `FindTools` lists the others by name with one line each, and shows how to call one when the model needs it. A model that calls one by name right away gets it too, and every call goes through the same checks. `"leanTools": "on"` does this for any model, and `"off"` never.

[Scripts and workflows](orchestration.md) help small models most. A script keeps long results out of the conversation, and a workflow keeps the steps in order. [Comparing models](evals.md) shows which of your models is up to the work.

## What the harness corrects

Small models make mistakes that larger ones don't. The harness

- reads tool calls that were written as plain text,
- fixes numbers and lists that were sent as text,
- keeps tool output short enough to fit,
- asks again after an empty reply, and
- stops a model that keeps repeating itself.

A corrected call goes through the same permission check as any other.

## Good to know

- Ollama's cloud models run on Ollama's servers, not yours. You are warned when you pick one.
- Local models are free, so `maxCostUsd` doesn't apply. A paid service added under `servers` isn't counted either.
- The simulated servers in the tests follow the documented APIs. The harness hasn't been tried with a real local model yet.
