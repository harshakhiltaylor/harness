# Known limits

## Safety

- **Deny rules for Bash match text.** A determined command can get past them. The sandbox is the real boundary.
- **`Read(...)` deny rules cover the file tools, not commands.**
- **Commands can read files outside the project,** apart from credentials. Paths that clearly lead outside ask first, but a link inside the project or a script you allowed won't.
- **A command with internet access can send out any file it can read.** One approved for this computer's servers can use any service on it, and a server it starts may be visible on your network.
- **Scripts, workflows and extensions** can't read your files, but they can tell whether a file exists, and can read system files and installed programs.
- **A workflow from a project can ask for anything the model could.** The question says which workflow is asking. Read it before you approve.
- **MCP servers and hooks run outside the sandbox** with your full access.
- **A web page can try to mislead the model.** The [guard](permissions.md#text-from-outside) asks before anything that could carry information out, and then it depends on you. Look at the address or the input before you approve it. Web searches, sites you allow by a rule and trusted MCP servers aren't covered. Nor is the output of commands you run yourself with `!`. A page can also offer many addresses and learn something from which ones are opened.
- **Notes and skills that read like planted instructions are turned away,** but only plain cases are caught. Read what you approve: both reach every later conversation.
- **Descriptions of MCP tools and skills** come from the server and are shown to the model before any of them is used. They don't count as text from outside, so only add servers you trust.
- **`auto` mode relies on a model's judgement,** which can be wrong.
- **`/undo`, `/rewind` and `/tree` cover files that commands changed, within limits.** Left out are files that git ignores, links, files above 1 MB, background jobs, and commands that change more than 200 files or 20 MB. Projects with more than 10,000 files or 64 MB aren't covered at all. When a changed file can't be brought back, the model is told in the command's result. Commit first if it matters.
- **`/watch` can't tell who wrote a comment.** It ignores changes to more than three files at once, but another program that writes one file can give the model an instruction. Approvals still apply.
- **A role's file limits cover the file tools.** Commands that could change files ask every time instead, so read them.
- **Saved conversations contain earlier versions of edited files.** Only your user account can read them.

## Cost

- Only Claude counts towards the spending limit. A paid service under `servers` doesn't.
- The limit is checked between requests, so the last one can go slightly over.

## What doesn't work

- Commands, `Grep`, scripts, workflows, extensions, PDFs and language servers need macOS.
- Interrupting an extension starts it again, so anything it kept in memory is lost.
- Going to another branch restores files in the project. Installed packages, databases and anything else a command did stay as they are.
- After a crash, subagents start again from the beginning. What a command changed before the crash can't be taken back with `/undo`.
- Background subagents end with the request that started them.
- `git init`, `git config` and `git remote add` fail in the sandbox, because git's settings are protected.
- PDFs are read as text. Scanned pages have none.
- `WebFetch` doesn't run a page's scripts, so some pages come out empty.
- A subagent's separate copy holds only committed files. Ignored ones are missing, apart from installed packages.
- `CodeMap` and `CodeSearch` work in projects with up to 20,000 files, and find definitions by how lines look. Unusual code can be missed.
- `/redo` doesn't survive a restart.
- A goal without a command is checked by a model, which can be wrong. Name a command where you can.
- Signing in to an MCP server needs one that lets new programs register themselves. For others, use a token in `headers`.
- `/btw` answers from the conversation only. It can't look anything up.
- Looking back costs a request, and it only runs while the harness is open. Small models often suggest little of use: drop what doesn't help.
- A model told only about the main tools may not think of looking up the others. Name a tool in your request if it should use one.
- Taking out old tool output can remove something the model still needed. It then has to run the call again.
- In an editor, unsaved text isn't seen and pictures can't be attached.
- Scheduled prompts stop when you quit.
- In full screen, hold Option (Fn in some terminals) to select text with the mouse.
- Making the window narrower can leave a stray line above the input box in some terminals.

## Not included

Voice input, remote sessions, sharing, and sign-in with a Claude subscription. These need a company's own services. A sandbox for Linux and Windows is missing as well, because it couldn't be tested here.
