"use client";
import { Table, type Column } from "@/components/ds/table/table";
import type { FeatureRow } from "@/lib/how-it-works";

const COLUMNS: Column<FeatureRow>[] = [
  { id: "feature", header: "Feature", cell: (r) => <span className="font-medium text-fg">{r.feature}</span>, className: "w-48" },
  { id: "models", header: "Models", cell: (r) => r.models },
  { id: "runs-on", header: "Runs on", cell: (r) => <span className="text-muted">{r.runsOn}</span> },
];

/** "What each feature uses": a table on wide screens, one card per feature on phones. */
export function FeatureTable({ rows, caption }: { rows: FeatureRow[]; caption: string }) {
  return <Table rows={rows} columns={COLUMNS} rowKey={(r) => r.id} caption={caption} hideCaption mobile="cards" testId="how-feature-table" />;
}
