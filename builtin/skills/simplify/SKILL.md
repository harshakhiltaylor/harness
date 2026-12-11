---
name: simplify
description: Simplify recently changed code without changing what it does. Use when asked to clean up or simplify.
---
Make the changed code simpler without changing what it does.

What to simplify: $ARGUMENTS

If nothing is named above, work on the uncommitted changes (`git diff HEAD`).

1. Run the project's tests first, so you know they pass.
2. Look for code that repeats something the project already has, layers that only pass things along, handling for cases that can't happen, unused options, and names that mislead.
3. Make one kind of change at a time. Leave code you weren't asked about alone.
4. Run the tests again and report what you simplified.
