// Drives the harness from another program. Asks one question, lets it read but not change anything, and prints the answer.
// Run it in a project: node client.mjs "what does this project do?"
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

const command = process.env.HARNESS?.split(" ") ?? ["harness"];
const harness = spawn(command[0], [...command.slice(1), "--rpc"], { stdio: ["pipe", "pipe", "inherit"] });
const send = (message) => harness.stdin.write(`${JSON.stringify(message)}\n`);

let asked = false;
let answer = "";
createInterface({ input: harness.stdout }).on("line", (line) => {
  const event = JSON.parse(line);
  if (event.type === "text") answer += event.text;
  else if (event.type === "tool_start") answer = ""; // what came before a tool call was commentary
  else if (event.type === "ask") send({ type: "answer", id: event.id, value: "no", note: "only look, don't change anything" });
  else if (event.type === "choose" || event.type === "pick") send({ type: "answer", id: event.id, value: null });
  else if (event.type === "idle" && !asked) {
    asked = true;
    send({ type: "prompt", text: process.argv[2] ?? "What does this project do? Two sentences." });
  } else if (event.type === "idle") {
    console.log(answer.trim());
    harness.stdin.end(); // quits
  }
});
harness.on("exit", (code) => (process.exitCode = code ?? 1));
