"use client";
import { useMemo } from "react";
import { Table } from "@/components/ds/table/table";
import type { MethodView } from "@/lib/leaderboard/view";
import { benchColumns, type BenchColumnContext } from "@/lib/ui-config/bench-columns";

export type MethodTableProps = BenchColumnContext & { methods: MethodView[]; caption?: string };

/** The method comparison: Table + the column config in lib/ui-config/bench-columns.tsx. */
export function MethodTable({ methods, caption = "Method comparison", tau, ceiling, costBasis }: MethodTableProps) {
  const columns = useMemo(() => benchColumns({ tau, ceiling, costBasis }), [tau, ceiling, costBasis]);
  return (
    <Table
      testId="method-table"
      caption={caption}
      hideCaption
      rows={methods}
      columns={columns}
      rowKey={(m) => m.key}
      rowTestId={(m) => `method-row-${m.key}`}
      defaultSort={{ columnId: "pass", direction: "desc" }}
      mobile="cards"
      empty={{ title: "No methods in this run" }}
    />
  );
}
