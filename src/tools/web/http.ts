// Downloads from the public web. Runs outside the sandbox, so it guards itself: the address is checked after the
// name is looked up, and the connection is made to that very address, so a name can't point somewhere private.
import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import zlib from "node:zlib";

const MAX_BYTES = 5_000_000;
const TIMEOUT_MS = 30_000;

const PRIVATE = new net.BlockList();
for (const [address, bits] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24],
  ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 3],
] as const) PRIVATE.addSubnet(address, bits, "ipv4");
// Of IPv6, only 2000::/3 is public. Some ranges in it carry an IPv4 address that could be private.
const PUBLIC_V6 = new net.BlockList();
PUBLIC_V6.addSubnet("2000::", 3, "ipv6");
const TUNNELS = new net.BlockList();
for (const [address, bits] of [["2001::", 23], ["2001:db8::", 32], ["2002::", 16]] as const) TUNNELS.addSubnet(address, bits, "ipv6");

export function isPublic(address: string): boolean {
  if (net.isIPv4(address)) return !PRIVATE.check(address, "ipv4");
  return net.isIPv6(address) && PUBLIC_V6.check(address, "ipv6") && !TUNNELS.check(address, "ipv6");
}

export interface Download {
  status: number;
  type: string;
  body: Buffer;
  /** Where the server sends us instead, if it does. */
  redirect: string | null;
}

/** Makes one request, without following redirects. `allowed` decides which addresses may be contacted. */
export function download(url: URL, signal: AbortSignal, allowed: (address: string) => boolean = isPublic): Promise<Download> {
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const refuse = () => new Error(`${host} is on a private network`);
  return new Promise((resolve, reject) => {
    if (net.isIP(host) && !allowed(host)) return reject(refuse());
    const lookup: net.LookupFunction = (name, options, done) =>
      dns.lookup(name, { ...options, all: true }, (err, found) => {
        if (err) return done(err, "");
        if (!found.length || !found.every((a) => allowed(a.address))) return done(refuse(), "");
        if (options.all) done(null, found);
        else done(null, found[0]!.address, found[0]!.family);
      });
    const request = (url.protocol === "https:" ? https : http).get(
      url,
      {
        agent: false, lookup, signal: AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]),
        headers: { accept: "text/html, text/*, application/json;q=0.9, */*;q=0.5", "accept-encoding": "gzip", "user-agent": "harness" },
      },
      (response) => {
        const chunks: Buffer[] = [];
        let size = 0;
        response.on("data", (chunk: Buffer) => {
          chunks.push(chunk);
          if ((size += chunk.length) > MAX_BYTES) request.destroy(new Error("the page is larger than 5 MB"));
        });
        response.on("error", reject);
        response.on("end", () => {
          try {
            const raw = Buffer.concat(chunks);
            const body = response.headers["content-encoding"] === "gzip" && raw.length ? zlib.gunzipSync(raw, { maxOutputLength: MAX_BYTES }) : raw;
            const { location } = response.headers;
            const status = response.statusCode ?? 0;
            const redirect = status >= 300 && status < 400 && location ? new URL(location, url).href : null;
            resolve({ status, type: response.headers["content-type"] ?? "", body, redirect });
          } catch (err) {
            reject(err);
          }
        });
      },
    );
    request.on("error", (err) => reject((err.cause as Error | undefined)?.name === "TimeoutError" ? new Error("no answer in time") : err));
  });
}
