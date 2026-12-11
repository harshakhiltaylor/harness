// Shows whether the tests passed the last time they ran, with the failures above the input. F2 runs them.
// Add it with: /extensions add examples/extensions/test-light.ts

interface Harness {
  status(text: string): void;
  panel(lines: (string | { text: string; style?: string })[]): void;
  key(key: string, command: string): void;
  command(name: string, about: string, run: (args: string, use: { tools: Record<string, (input: object) => Promise<string>> }) => unknown): void;
  on(event: string, run: (details: any) => unknown): void;
}

const COMMAND = "npm test";

export default function (harness: Harness) {
  function show(output: string) {
    const passed = /^Exit code 0\./.test(output);
    const failures = output.split("\n").filter((l) => /^\s*(✖|✗|×|not ok|FAIL)/.test(l));
    harness.status(passed ? "tests pass" : "tests FAIL");
    harness.panel(passed ? [] : [{ text: "The tests fail:", style: "error" }, ...failures.slice(0, 5)]);
  }

  // Also when the model runs them.
  harness.on("postToolUse", ({ tool, input, output }) => {
    if (tool === "Bash" && input.command.startsWith(COMMAND)) show(output);
  });

  harness.command("light", "run the tests", async (_args, { tools }) => {
    harness.status("testing...");
    show(await tools.Bash!({ command: COMMAND }));
  });
  harness.key("f2", "/light");
}
