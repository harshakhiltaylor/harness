import assert from "node:assert/strict";
import { test } from "node:test";
import { sum } from "../sum.js";

test("adds up a list", () => assert.equal(sum([1, 2, 3]), 6));
test("works for one number and for none", () => assert.deepEqual([sum([5]), sum([])], [5, 0]));
test("works for other numbers", () => assert.equal(sum([-1, 0.5, 10]), 9.5));
