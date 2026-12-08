"use client";
import { useMemo } from "react";
import { Table } from "@/components/ds/table/table";
import type { BenchRow } from "@/lib/leaderboard/view";
import { benchColumns, type BenchColumnContext } from "@/lib/ui-config/bench-columns";

export type MethodTableProps = BenchColumnContext & { rows: BenchRow[]; caption?: string };

/** The method comparison: Table + the column config in lib/ui-config/bench-columns.tsx. */
export function MethodTable({ rows, caption = "Method comparison", tau, ceiling, costBasis, passNote }: MethodTableProps) {
  const columns = useMemo(() => benchColumns({ tau, ceiling, costBasis, passNote }), [tau, ceiling, costBasis, passNote]);
  return (
    <Table
      testId="method-table"
      caption={caption}
      hideCaption
      rows={rows}
      columns={columns}
      rowKey={(r) => r.key}
      rowTestId={(r) => (r.kind === "method" ? `method-row-${r.key}` : r.key)}
      defaultSort={{ columnId: "pass", direction: "desc" }}
      mobile="cards"
      empty={{ title: "No methods in this run" }}
    />
  );
}
