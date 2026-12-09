import type { ReactNode } from "react";
import type { ComponentProps } from "react";
import { cn } from "../_internal/cn";
import { Alert } from "../alert/alert";
import { Skeleton } from "../skeleton/skeleton";
import { testIdAttr, type TestIdProp } from "../_internal/test-id";

export type ChartSeries = { key: string; label: string; /** 1..8 → var(--chart-N) */ color: 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 };

export type ChartData = { columns: string[]; rows: (string | number | null)[][] };

export type ChartCardProps = TestIdProp & {
  title: string;
  description?: ReactNode;
  series?: ChartSeries[];
  /** The same numbers as a table for screen readers (charts are images to them). */
  data: ChartData;
  state?: "loading" | "error" | "empty" | "ready";
  error?: string;
  /** The chart body (Recharts etc., in track C). Should be aria-hidden; the table carries the data. */
  children?: ReactNode;
  /** Height of the chart area. */
  height?: number;
  actions?: ReactNode;
  className?: string;
};

export const chartColor = (n: ChartSeries["color"]) => `var(--chart-${n})`;

/** Frame for a chart: title, legend, loading/error/empty states and a screen-reader-only data table. */
export function ChartCard({ title, description, series = [], data, state = "ready", error, children, height = 240, actions, className, testId, ...rest }: ChartCardProps & Omit<ComponentProps<"figure">, keyof ChartCardProps>) {
  return (
    <figure aria-label={title} {...testIdAttr(testId)} {...rest} className={cn("rounded-2xl border border-line bg-surface p-5", className)}>
      <div className="mb-4 flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <span className="block text-h3">{title}</span>
          {description && <span className="block text-body text-muted">{description}</span>}
        </div>
        {actions}
      </div>
      {series.length > 0 && (
        <ul className="mb-3 flex flex-wrap gap-x-4 gap-y-1 text-caption text-muted" aria-label="Legend">
          {series.map((s) => (
            <li key={s.key} className="flex items-center gap-1.5">
              <span aria-hidden className="h-2.5 w-2.5 rounded-sm" style={{ background: chartColor(s.color) }} />
              {s.label}
            </li>
          ))}
        </ul>
      )}
      <div style={{ height }} className="relative">
        {state === "loading" && <Skeleton className="h-full w-full" />}
        {state === "error" && <Alert tone="bad" title="Couldn't load this chart">{error ?? "Something went wrong."}</Alert>}
        {state === "empty" && <div className="grid h-full place-items-center rounded-xl border border-dashed border-line-strong text-body text-muted">No data yet</div>}
        {state === "ready" && <div aria-hidden className="h-full w-full">{children}</div>}
      </div>
      {state === "ready" && (
        // The wrapper does the hiding: an sr-only <table> still lays its cells out at full width
        // and makes narrow pages scroll sideways; a 1px overflow-hidden div clips them.
        <div className="sr-only">
          <table>
            <caption>{title}</caption>
            <thead>
              <tr>
                {data.columns.map((c) => (
                  <th key={c} scope="col">
                    {c}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {data.rows.map((r, i) => (
                <tr key={i}>
                  {r.map((v, j) => (j === 0 ? <th key={j} scope="row">{v ?? "—"}</th> : <td key={j}>{v ?? "—"}</td>))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </figure>
  );
}
