import { z } from "zod";
import { tool } from "../tool.ts";

export const JOB = tool({
  name: "Job",
  description: "Read new output from a background command, or stop it.",
  schema: z.strictObject({
    id: z.number().int().min(1),
    action: z.enum(["read", "stop"]),
    wait_seconds: z.number().int().min(0).max(60).optional().describe("With read: wait this long for it to finish"),
  }),
  action: () => ({ kind: "internal" }),
  preview: (i) => `${i.action} job ${i.id}`,
  run: (i, ws, signal) => (i.action === "stop" ? ws.jobs.stop(i.id) : ws.jobs.read(i.id, i.wait_seconds ?? 0, signal)),
});
