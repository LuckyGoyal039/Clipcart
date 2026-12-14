"use client";
import { Badge } from "@/components/ds/badge/badge";
import { Table, type Column } from "@/components/ds/table/table";
import type { IoRow } from "@/lib/how-it-works";

const COLUMNS: Column<IoRow>[] = [
  { id: "io", header: "Input → output", cell: (r) => <span className={r.built ? "font-medium text-fg" : "font-medium text-muted"}>{r.io}</span>, className: "w-72" },
  {
    id: "status",
    header: "Status",
    cell: (r) => (r.built ? <Badge tone="ok">Built</Badge> : <Badge>Not built</Badge>),
    className: "w-28",
  },
  { id: "result", header: "What you get", cell: (r) => <span className="text-muted">{r.result}</span> },
];

/** "Inputs in, media out": a table on wide screens, one card per row on phones. */
export function FeatureTable({ rows, caption }: { rows: IoRow[]; caption: string }) {
  return <Table rows={rows} columns={COLUMNS} rowKey={(r) => r.id} caption={caption} hideCaption mobile="cards" testId="how-feature-table" />;
}
