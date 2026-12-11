import { type Network, type Running, type RunResult, startSandboxed } from "../../safety/sandbox.ts";
import { clip } from "../../safety/text.ts";
import { MAX_OUTPUT } from "../tool.ts";

/** Commands left running in the background. They all stop when the harness exits. */
export class Jobs {
  private jobs: { command: string; running: Running; result: RunResult | null }[] = [];

  start(command: string, network: Network, root: string): number {
    if (this.jobs.filter((j) => !j.result).length >= 5) throw new Error("5 jobs are already running; stop one first");
    const running = startSandboxed(["/bin/bash", "-c", command], {
      root, network, timeoutMs: 2 * 60 * 60 * 1000, keepLatest: true,
    });
    const job = { command, running, result: null as RunResult | null };
    running.done.then(
      (r) => (job.result = r),
      (err) => (job.result = { code: null, output: String(err), timedOut: false }),
    );
    return this.jobs.push(job);
  }

  private get(id: number) {
    const job = this.jobs[id - 1];
    if (!job) throw new Error(`there is no job ${id}`);
    return job;
  }

  /** New output and status. Waits up to `seconds` for the job to finish. */
  async read(id: number, seconds: number, signal?: AbortSignal): Promise<string> {
    const { running } = this.get(id);
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, seconds * 1000);
      const stop = () => (clearTimeout(timer), resolve());
      running.done.then(stop, stop);
      signal?.addEventListener("abort", stop, { once: true });
    });
    return `Job ${id}: ${this.status(id)}\n${clip(running.takeOutput(), MAX_OUTPUT) || "(no new output)"}`;
  }

  async stop(id: number): Promise<string> {
    const { running } = this.get(id);
    running.kill();
    return this.read(id, 5);
  }

  private status(id: number): string {
    const { result } = this.get(id);
    if (!result) return "running";
    return result.timedOut ? "stopped after 2 hours" : result.code === null ? "stopped" : `finished with exit code ${result.code}`;
  }

  stopAll() {
    this.jobs.forEach((j) => j.running.kill());
  }

  list = () => this.jobs.map((j, i) => `${i + 1}  ${this.status(i + 1)}  ${j.command}`);
}
