import fs from "node:fs";
import { z } from "zod";
import type { Tool } from "../tool.ts";

/** A JSON Schema, written out or in a file. */
export function readSchema(given: string): Record<string, unknown> {
  let schema: unknown;
  try {
    schema = JSON.parse(given.trim().startsWith("{") ? given : fs.readFileSync(given, "utf8"));
  } catch (err) {
    throw new Error(`--json-schema can't be read: ${(err as Error).message}`);
  }
  if (!schema || (schema as { type?: unknown }).type !== "object") throw new Error('--json-schema needs a schema with "type": "object" at the top.');
  return schema as Record<string, unknown>;
}

/** Lets the model hand in its final answer as data. An answer that doesn't fit is sent back like any other wrong input. */
export function answerTool(jsonSchema: Record<string, unknown>) {
  let given: { value: unknown } | undefined;
  let schema: z.ZodType;
  try {
    schema = z.fromJSONSchema(jsonSchema as Parameters<typeof z.fromJSONSchema>[0]);
  } catch (err) {
    throw new Error(`--json-schema isn't a schema that can be checked: ${(err as Error).message}`);
  }
  const tool: Tool = {
    name: "Answer",
    description: "Hand in your final answer as data. Call this once, when the work is done. If you call it again, the last answer counts.",
    schema,
    jsonSchema,
    action: () => ({ kind: "internal" }),
    preview: (input) => JSON.stringify(input),
    run: async (value) => {
      given = { value };
      return "Received. Finish with a one-line reply.";
    },
  };
  return { tool, given: () => given, request: "When the work is done, hand in your answer with the Answer tool." };
}
