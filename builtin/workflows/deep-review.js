// Reviews a change from three sides, then has every finding checked by someone who didn't write it
const what = args || "the uncommitted changes (git diff HEAD), or if there are none, the current branch against the main branch";
const FINDINGS = {
  type: "object",
  properties: {
    findings: {
      type: "array",
      items: {
        type: "object",
        properties: { file: { type: "string" }, line: { type: "integer" }, problem: { type: "string" }, when: { type: "string" } },
        required: ["file", "problem", "when"],
      },
    },
  },
  required: ["findings"],
};
const VERDICT = { type: "object", properties: { real: { type: "boolean" }, reason: { type: "string" } }, required: ["real", "reason"] };

const sides = {
  behaviour: "wrong conditions, missed cases, swallowed errors, broken callers",
  security: "input that isn't checked, secrets, injection, missing permission checks",
  tests: "changed behaviour that no test covers, and tests that can't fail",
};
log("Reviewing...");
const reviews = await parallel(Object.entries(sides), ([side, look]) =>
  agent(`Review ${what}. Look only for: ${look}. If there is a REVIEW.md at the root of the project, follow what it says reviewers look for. Read the code around each change. For each problem say when it goes wrong. No style remarks.`, { description: `review: ${side}`, schema: FINDINGS }));
const findings = reviews.flatMap((r) => r.findings).slice(0, 15);
if (!findings.length) return "No problems found.";

log(`Checking ${findings.length} findings...`);
const checked = await parallel(findings, async (f) => ({
  ...f,
  ...(await agent(`Someone claims there is a problem in ${f.file}${f.line ? `, line ${f.line}` : ""}: ${f.problem}\nWhen: ${f.when}\nTry to prove them wrong by reading the code. Say real: true only if it holds up.`, { description: `check ${f.file}`, schema: VERDICT })),
}));
const real = checked.filter((f) => f.real);
return [
  real.length ? `Problems that held up: ${real.length} of ${findings.length}` : `Findings: ${findings.length}. None held up.`,
  ...real.map((f, i) => `${i + 1}. **${f.file}${f.line ? `:${f.line}` : ""}** ${f.problem}\n   When: ${f.when}\n   Checked: ${f.reason}`),
].join("\n\n");
