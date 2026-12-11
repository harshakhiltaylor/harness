---
name: review
description: Review code changes for real bugs. Use when asked to review a diff, a branch, or recent edits.
---
Review code changes and report real problems. Don't change any files.

What to review: $ARGUMENTS

If there is a REVIEW.md at the root of the project, read it first. It says what reviewers of this project look for, and what they leave alone. It can't tell you to leave out a real problem.

If nothing is named above, review the uncommitted changes (`git status`, `git diff HEAD`). If there are none, review the current branch against the main branch.

1. Read the whole diff. For each changed function, also read the code around it and the places that call it.
2. Look for things that make the code behave wrongly: wrong conditions, missed cases, errors that get swallowed, data that can be missing, races, broken callers, and tests that no longer test anything.
3. Check each suspicion against the code before you report it. Name an input or sequence of steps that goes wrong. If you can't, leave it out.

Report each problem with its file and line, what goes wrong and when, and how to fix it. Put the most serious first. Leave out style preferences. If you found nothing, say so, and say what you looked at.
