// Reports what the agent does as OpenTelemetry traces, for tools such as Jaeger, Grafana or Langfuse.
// Only names, sizes, times and costs are sent. What was said, and what is in your files, stays here.
// https://opentelemetry.io/docs/specs/semconv/gen-ai/
import { randomBytes } from "node:crypto";

type Value = string | number | boolean;
type Values = Record<string, Value | undefined>;

export interface Span {
  trace: string;
  id: string;
  /** Finishes it. Anything but an empty problem marks it as failed. */
  end(values?: Values, problem?: string): void;
}

const MAX_WAITING = 2000;

const attributes = (values: Values) =>
  Object.entries(values).flatMap(([key, v]) =>
    v === undefined ? [] : [{ key, value: typeof v === "string" ? { stringValue: v } : typeof v === "boolean" ? { boolValue: v } : Number.isInteger(v) ? { intValue: String(v) } : { doubleValue: v } }]);

const nanos = (ms: number) => `${BigInt(Math.round(ms * 1000)) * 1000n}`;

export class Trace {
  private url: string;
  private warn: (text: string) => void;
  private waiting: object[] = [];
  private failed = false;

  constructor(endpoint: string, warn: (text: string) => void) {
    this.url = `${endpoint.replace(/\/+$/, "")}/v1/traces`;
    this.warn = warn;
  }

  start(name: string, parent: Span | null, values: Values = {}): Span {
    const trace = parent?.trace ?? randomBytes(16).toString("hex");
    const id = randomBytes(8).toString("hex");
    const began = performance.timeOrigin + performance.now();
    let ended = false;
    return {
      trace, id,
      end: (more = {}, problem = "") => {
        if (ended || this.waiting.length >= MAX_WAITING) return;
        ended = true;
        this.waiting.push({
          traceId: trace, spanId: id, ...(parent ? { parentSpanId: parent.id } : {}), name, kind: name.startsWith("chat") ? 3 : 1,
          startTimeUnixNano: nanos(began), endTimeUnixNano: nanos(performance.timeOrigin + performance.now()),
          attributes: attributes({ ...values, ...more }), status: problem ? { code: 2, message: problem } : {},
        });
      },
    };
  }

  /** Sends what has finished. Never holds up or breaks the work: a collector that isn't there is mentioned once. */
  async send(): Promise<void> {
    const spans = this.waiting.splice(0);
    if (!spans.length) return;
    const body = { resourceSpans: [{ resource: { attributes: attributes({ "service.name": "harness" }) }, scopeSpans: [{ scope: { name: "harness" }, spans }] }] };
    try {
      const r = await fetch(this.url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), redirect: "error", signal: AbortSignal.timeout(5000) });
      await r.body?.cancel();
      if (!r.ok) throw new Error(`it answered ${r.status}`);
      this.failed = false;
    } catch (err) {
      if (!this.failed) this.warn(`Couldn't send traces to ${this.url}: ${(err as Error).message}`);
      this.failed = true;
    }
  }
}
