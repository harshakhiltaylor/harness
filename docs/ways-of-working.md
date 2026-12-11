# Ways of working

A plain request is the usual way. These help when you want more certainty, several attempts, or tighter limits. Each of them goes through the same [permission check](permissions.md) as everything else.

## Checks

Tell the harness how to check this project, and it does so whenever a request changed files:

```
/checks format npm run format
/checks lint npm run lint
/checks test npm test
```

They run in that order, in the [sandbox](permissions.md#the-sandbox), and can reach servers on this computer but not the internet. If one fails, the model gets the output and goes on working, up to three times. Then it stops and you see that the checks still fail. `/checks run` runs them now, and `/checks unset test` removes one.

They're saved in your own [settings](settings.md#working) for this folder. A project can't bring its own, because they run without asking.

Without checks, the model is expected to find out for itself whether its work runs. If it changed code and ran nothing afterwards, it's sent back once to do that, or to say why it can't. Only looking at files doesn't count. `"verify": false` turns this off.

## Goals

```
/goal move the parser to the new API until `npm test`
/goal every public function in src/api has a description
```

The model works in rounds, at most ten. With a command at the end, the goal is reached when the command succeeds. Without one, a separate subagent looks at the project after each round and says what is missing. It can only read, and isn't told what the model claims to have done.

It stops early when a round changes nothing and the same thing is still missing, and at your [spending limit](settings.md#limits). The command runs in the sandbox without asking, since you typed it.

In a script, `harness -p "/goal ..."` ends with exit code 0 only if the goal was reached.

## Races

```
/race 3 make the search faster
/race claude-opus-5-5,ollama/qwen3-coder:30b fix the flaky login test
```

Two to four attempts work on the same task, each in its own copy of the last commit. Attempts by the same model are each told to approach it differently. Your [checks](#checks) run in every copy, and the attempts that pass come first. You can look at what each changed before you choose.

The chosen changes are put into your files without committing them, and `/undo` takes them back. The branches of the others are deleted. If you choose none, all branches stay and you're told their names.

Changes you haven't committed aren't part of the copies. With Claude, every attempt costs as much as doing the task once.

## A second opinion

```
/consult claude-fable-5-2 is the locking in src/queue.ts sound?
```

Another model looks at the project, without seeing the conversation and without being able to change anything. Its answer is shown to you and passed on to your model with your next request.

Set `advisor` to leave out the name. The model then also has a `Consult` tool, to ask on its own when it's stuck or about to do something risky. Code goes to the service that runs the advisor, so choose one you trust with it.

## Roles

A role limits the whole conversation to certain tools or files:

| Role | May change |
| --- | --- |
| `docs` | Markdown and text files |
| `tests` | Tests, not the code they test |
| `reviewer` | Nothing |

`/role docs` starts one and `/role none` ends it. The status line shows it. Limits are enforced by the harness, not left to the model, and cover its subagents and scripts too. While files are limited, a command that could change something asks every time, whatever your rules say.

Add your own as `~/.harness/roles/<name>.md`:

```markdown
---
description: Works on the database. Can change only migrations.
tools: Read, Grep, Glob, Edit, Write, Bash
files: "db/migrations/**, docs/db/*.md"
model: claude-sonnet-5-5
---
You write migrations. Each one has to be reversible.
```

Only the description is needed. A role can only take away: your rules and the mode still apply. Projects can have roles in `.harness/roles/`, but those can't choose a model or replace a role with the same name that is yours or included.

## Working from your editor

After `/watch on`, or with `harness --watch`, a comment that ends in `AI!` becomes a request when you save the file. One that ends in `AI?` is answered without changing anything.

```ts
// handle the empty list too AI!
// why is this sorted twice? AI?
```

Comments starting with `#`, `--`, `;`, `%`, `/*` and `<!--` work as well, and the mark can also come first. The model removes the comment when it's done.

Changes to more than three files at once are ignored, since those come from `git pull` or a formatter and the comments may not be yours. A comment in a single file that something else wrote would still count, so leave this off while other programs change your files. Requests that start this way need the same approvals as ones you type.

## A question on the side

`/btw why is there a second cache?` is answered from what the model already knows, without using tools. Neither the question nor the answer becomes part of the conversation, so it doesn't distract the model or fill up its memory. It works while the model is busy as well, and the work goes on meanwhile.

## Looking back

`/search database migration` finds earlier conversations in this folder by what was asked and answered, and continues the one you pick. The model can search them too, with `Recall`. This compares words on your computer and costs nothing.

`/learn` asks the model what this conversation taught: corrections you made, commands that worked, traps, and ways of working worth repeating. You go through its suggestions one by one and keep each as a [note](extending.md#memory) or a [skill](extending.md#skills-the-agent-writes), drop it, or decide later. Nothing is kept without you, because notes and skills reach every later conversation.

The harness also looks back by itself every 10 requests (`reviewEvery`), while you go on working. What it finds waits, and it tells you; `/pending` goes through it the same way. It doesn't look back once there is [text from outside](permissions.md#text-from-outside) in the conversation, since that could have planted what it suggests. Each look back is one more request to the model, which costs money with Claude. `reviewModel` can name a cheaper model for it, which then gets the conversation as text.

## Reviews

`/review`, `/security-review` and `/deep-review` follow a `REVIEW.md` at the root of the project. Write down what reviewers there look for and what they leave alone. It can't make them leave out a real problem.

## A fresh start

`/handoff add paging to the API` has the model write down what the next step needs: files, decisions, what didn't work. After you've seen the notes, a new conversation starts with only those. Unlike `/compact`, it keeps what matters for that goal rather than a bit of everything. `/resume` has the old conversation.

## A commit for each request

With `"autoCommit": true`, every request that changed files ends with a commit of those files, named after the request. Left out are files you had changed yourself before the request, and anything else you have staged. Nothing is committed when the [checks](#checks) fail.

Git hooks don't run for these commits, because they would run outside the sandbox.
