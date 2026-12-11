---
name: debug
description: Find the cause of a bug from evidence before changing anything. Use for bugs whose cause isn't clear, flaky tests, and fixes that didn't hold.
---
Find out why this happens, prove it, then fix it.

The problem: $ARGUMENTS

1. **See it fail.** Find the shortest command or test that shows the problem, and run it. If you can't make it fail, say what you tried and ask what is different where it does.
2. **List possible causes.** Write down three to five that would explain everything seen so far. For each, say what you would see if it were true, and what would rule it out.
3. **Collect evidence.** Add log lines that tell those causes apart, each marked `DEBUG-HARNESS` so that they can be found again. Run the failing case and read the output. Don't change any behaviour yet.
4. **Narrow it down.** Cross off what the output rules out. If nothing is left, go back to step 2 with what you know now. Don't fix a guess.
5. **Fix the cause**, not the place where it shows. Keep the change small.
6. **Prove it.** Run the failing case again. Add a test that fails without the fix, if the project has tests, and run the others.
7. **Clean up.** Remove every line marked `DEBUG-HARNESS`, and search for the mark to be sure.

At the end, say what the cause was, what shows it, what you changed, and what you checked.
