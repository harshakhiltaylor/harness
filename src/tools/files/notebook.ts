// Jupyter notebooks: shown as numbered cells, and edited one cell at a time.
import { z } from "zod";
import { clip } from "../../safety/text.ts";
import { type Tool, tool } from "../tool.ts";

const text = z.union([z.string(), z.array(z.string())]).transform((s) => (Array.isArray(s) ? s.join("") : s));
const Notebook = z.looseObject({
  nbformat: z.number(),
  nbformat_minor: z.number().default(0),
  cells: z.array(z.looseObject({ cell_type: z.string(), source: text, outputs: z.array(z.any()).optional() })),
});

function parse(content: string) {
  const raw = JSON.parse(content);
  const result = Notebook.safeParse(raw);
  if (!result.success || raw.nbformat < 4) throw new Error("this isn't a notebook in a format from the last ten years (nbformat 4)");
  return { raw, cells: result.data.cells };
}

function outputText(o: any): string {
  const join = (v: unknown) => (Array.isArray(v) ? v.join("") : String(v ?? ""));
  if (o.output_type === "stream") return join(o.text);
  if (o.output_type === "error") return `${o.ename}: ${o.evalue}`;
  const plain = o.data?.["text/plain"];
  return plain ? join(plain) : `[${Object.keys(o.data ?? {}).join(", ") || "output"} not shown]`;
}

export function showNotebook(content: string): string {
  const { cells } = parse(content);
  return cells.map((c, i) => {
    const out = (c.outputs ?? []).map(outputText).join("\n").trim();
    return `<cell number="${i + 1}" type="${c.cell_type}">\n${c.source}\n${out ? `<output>\n${clip(out, 4000)}\n</output>\n` : ""}</cell>`;
  }).join("\n") || "(no cells)";
}

export const NOTEBOOK_EDIT: Tool = tool({
  name: "NotebookEdit",
  description:
    "Change one cell of a Jupyter notebook you have already read. replace swaps the cell's source and clears its output, " +
    "insert adds a new cell after the given one (0 for the start), delete removes it.",
  schema: z.strictObject({
    path: z.string(),
    action: z.enum(["replace", "insert", "delete"]),
    cell: z.number().int().min(0).describe("Cell number as shown by Read, starting at 1"),
    source: z.string().optional(),
    type: z.enum(["code", "markdown"]).optional().describe("For insert. Defaults to code"),
  }),
  action: (i) => ({ kind: "write", path: i.path }),
  preview: (i) => `${i.path}: ${i.action} cell ${i.cell}${i.source === undefined ? "" : `\n${clip(i.source, 4000)}`}`,
  async run(i, ws) {
    const file = ws.resolve(i.path, true);
    const before = ws.currentVersion(file);
    if (!before) throw new Error("the file doesn't exist");
    const { raw } = parse(before.toString("utf8"));
    const cells: any[] = raw.cells;
    if (i.cell > cells.length || (i.cell === 0 && i.action !== "insert")) throw new Error(`there is no cell ${i.cell}`);
    if (i.action !== "delete" && i.source === undefined) throw new Error("source is missing");
    if (i.action === "delete") cells.splice(i.cell - 1, 1);
    else {
      const source = i.source!.split(/(?<=\n)/); // how Jupyter stores it: one string per line
      if (i.action === "replace") {
        const cell = cells[i.cell - 1];
        cell.source = source;
        if (cell.cell_type === "code") Object.assign(cell, { outputs: [], execution_count: null });
      } else {
        const type = i.type ?? "code";
        const id = raw.nbformat_minor >= 5 ? { id: Math.random().toString(36).slice(2, 10) } : {};
        cells.splice(i.cell, 0, { cell_type: type, ...id, metadata: {}, source, ...(type === "code" ? { outputs: [], execution_count: null } : {}) });
      }
    }
    ws.save(file, JSON.stringify(raw, null, 1) + "\n", before);
    return `${{ replace: "Replaced", insert: "Added a cell after", delete: "Deleted" }[i.action]} cell ${i.cell} in ${i.path}. Cell numbers may have changed.`;
  },
});
