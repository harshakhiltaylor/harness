---
name: commit
description: Commit the current changes with a message that fits the project
---
Commit the current changes. $ARGUMENTS

1. Look at `git status`, `git diff HEAD` and `git log --oneline -10`.
2. Decide which changes belong together. If there are unrelated changes, or files that look like they shouldn't be committed (credentials, build output, large files), ask before going on.
3. Add the files by name, not with `git add -A`.
4. Commit with a message in the style of the earlier ones. Say what changed and why.
5. If a hook of the repository refuses the commit, fix the cause. Don't skip hooks, don't amend earlier commits, and don't push.

Finish with the commit's id and first line.
