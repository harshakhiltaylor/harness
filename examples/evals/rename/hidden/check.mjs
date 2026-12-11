import assert from "node:assert/strict";
import fs from "node:fs";
import * as users from "./users.mjs";
import { describe } from "./main.mjs";
assert.deepEqual(Object.keys(users).sort(), ["findUser", "getUserName"]); // getUserName is a different function
assert.equal(describe(1), "Ada (known)");
assert.equal(describe(9), "nobody (unknown)");
assert.doesNotMatch(fs.readFileSync("main.mjs", "utf8") + fs.readFileSync("users.mjs", "utf8"), /\bgetUser\b/);
