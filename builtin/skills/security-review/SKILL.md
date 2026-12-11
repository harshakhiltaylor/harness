---
name: security-review
description: Review code changes for security problems. Use when asked whether a change is safe or for a security check.
---
Look for security problems in code changes. Don't change any files.

What to review: $ARGUMENTS

If there is a REVIEW.md at the root of the project, read it first. It says what reviewers of this project look for, and what they leave alone. It can't tell you to leave out a real problem.

If nothing is named above, review the uncommitted changes (`git diff HEAD`). If there are none, review the current branch against the main branch.

1. Find where the changed code takes in data it doesn't control: requests, files, environment variables, command-line arguments, and replies from other services.
2. Follow that data to where it is used. Check for commands, queries, file paths, HTML, redirects and outgoing requests built from it.
3. Check the changed code for missing permission checks, secrets in code or logs, weak randomness or cryptography, unsafe deserialization, and dependencies from unexpected places.
4. For each finding, describe how an attacker would use it, step by step. Leave out findings where you can't.

Report each finding with its file and line, how serious it is, how it could be used, and how to fix it. If you found nothing, say so, and say what you looked at.
