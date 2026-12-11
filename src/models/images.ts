import type { Block } from "./model.ts";

const KINDS: { type: "image/png" | "image/jpeg" | "image/gif" | "image/webp"; start: RegExp }[] = [
  { type: "image/png", start: /^\x89PNG\r\n\x1a\n/ },
  { type: "image/jpeg", start: /^\xff\xd8\xff/ },
  { type: "image/gif", start: /^GIF8[79]a/ },
  { type: "image/webp", start: /^RIFF[\s\S]{4}WEBP/ },
];
const MAX_IMAGE = 3_500_000; // the API's limit is 5 MB once encoded

/** Reads an image by its content, not its name. Null if it isn't one. */
export function imageBlock(content: Buffer): Block | null {
  const kind = KINDS.find((k) => k.start.test(content.subarray(0, 16).toString("latin1")));
  if (!kind) return null;
  if (content.length > MAX_IMAGE) throw new Error("the image is larger than 3.5 MB");
  return { type: "image", source: { type: "base64", media_type: kind.type, data: content.toString("base64") } };
}
