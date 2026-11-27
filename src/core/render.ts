import type { NotifyBlock } from "./registry.js";

export interface Rendered {
  body: string;
}

/**
 * 通知快照在发布时渲染一次，投递时不重渲染。
 * 标题不在这里渲染：发布方单独传 title，避免推送与 notify.pull 各多一行重复标题。
 */
export function renderBlocks(blocks: NotifyBlock, _mode: "markdown" = "markdown"): Rendered {
  const lines: string[] = [];
  const { table, notes } = blocks;
  if (table !== undefined && table.rows.length > 0) {
    lines.push(...markdownTable(table.columns, table.rows));
  }
  for (const note of notes ?? []) lines.push(note);
  return { body: lines.join("\n") };
}

function markdownTable(columns: string[], rows: string[][]): string[] {
  const head = `| ${columns.join(" | ")} |`;
  const sep = `| ${columns.map(() => "---").join(" | ")} |`;
  const body = rows.map((r) => `| ${columns.map((_, i) => cell(r[i])).join(" | ")} |`);
  return [head, sep, ...body];
}

function cell(v: string | undefined): string {
  return (v ?? "").replace(/\|/g, "／").replace(/\n/g, " ");
}
