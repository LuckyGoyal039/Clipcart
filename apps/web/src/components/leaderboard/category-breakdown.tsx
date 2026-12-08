"use client";
import { useState } from "react";
import { ChartCard } from "@/components/ds/chart-card/chart-card";
import { IntervalChart } from "@/components/ds/interval/interval-chart";
import { SegmentedControl } from "@/components/ds/segmented-control/segmented-control";
import type { BenchmarkRun } from "@/lib/leaderboard/schema";
import { CATEGORY_METRICS, LENIENT_NOTE, categoryChart, type CategoryMetric } from "@/lib/leaderboard/view";

const BASIS = {
  subjects_only: "One prompt per category in this run, so each interval reflects the variation between people only.",
  subjects_and_prompts: "Intervals resample people and prompts.",
  mixed: "Some categories have one prompt (intervals over people only), others several.",
} as const;

/** Per-category results with a metric switch; dots are values, whiskers 95% intervals. */
export function CategoryBreakdown({ run, initialMetric = "identityPassRate" }: { run: BenchmarkRun; initialMetric?: CategoryMetric }) {
  const [metric, setMetric] = useState<CategoryMetric>(initialMetric);
  const chart = categoryChart(run, metric);
  const spec = CATEGORY_METRICS.find((m) => m.value === metric)!;
  const fmt = (v: number) => (chart.percent ? `${Math.round(v * 100)}%` : metric === "clipMean" ? v.toFixed(0) : v.toFixed(2));
  const cell = (v: number | null) => (v == null ? null : chart.percent ? `${Math.round(v * 100)}%` : v.toFixed(metric === "clipMean" ? 1 : 2));
  // Each group row: one 10px mark per series, 6px gaps, 20px padding, 1px border; then the axis (and marker) rows.
  const height = chart.groups.length * (chart.series.length * 16 + 15) + (chart.marker ? 52 : 30);
  return (
    <ChartCard
      testId="category-chart"
      title={`${spec.label} by prompt category`}
      description={`${BASIS[chart.ciBasis]}${chart.marker ? " The dashed line is the pass threshold τ." : ""}${metric === "identityPassRate" && run.threshold.warning ? ` Note: ${LENIENT_NOTE}.` : ""}`}
      series={chart.series.map((s) => ({ key: s.key, label: s.label, color: s.slot }))}
      height={height}
      actions={
        <SegmentedControl
          label="Category metric"
          variant="track"
          options={CATEGORY_METRICS.map((m) => ({ value: m.value, label: m.label, testId: `category-metric-${m.value}` }))}
          value={metric}
          onValueChange={setMetric}
        />
      }
      data={{
        columns: ["Category", ...chart.series.flatMap((s) => [s.label, `${s.label} 95% interval`])],
        rows: chart.groups.map((g) => [
          g.label,
          ...g.points.flatMap((p) => [cell(p.value), p.ci ? `${cell(p.ci[0])} to ${cell(p.ci[1])}` : null]),
        ]),
      }}
    >
      <IntervalChart
        groups={chart.groups}
        series={chart.series.map((s) => ({ key: s.key, label: s.label, color: s.slot }))}
        domain={chart.domain}
        format={fmt}
        marker={chart.marker}
      />
    </ChartCard>
  );
}
