import type { ReactNode } from "react";
import { cn } from "@/components/ds/_internal/cn";
import { Tooltip } from "@/components/ds/tooltip/tooltip";
import type { BarChartData } from "@/lib/how-it-works";

/** Room kept at the end of every track for the value label, so the longest bar's label still fits. */
const LABEL_ROOM = "4.5rem";

/**
 * One-series horizontal bars. Each row is focusable: hover or focus shows the breakdown, and its
 * accessible name carries the same text. "Show as a table" has every number in plain rows.
 */
export function BarChart({ data, footer, testId }: { data: BarChartData; footer?: ReactNode; testId?: string }) {
  const titleId = `chart-${data.id}-title`;
  return (
    <figure aria-labelledby={titleId} data-testid={testId} className="rounded-2xl border border-line bg-surface p-5">
      <h3 id={titleId} className="text-h3">
        {data.title}
      </h3>
      <p className="mt-1 text-body text-muted">{data.description}</p>

      <div className="mt-5 grid grid-cols-[7rem_minmax(0,1fr)] items-center gap-x-3 gap-y-1 sm:grid-cols-[9.5rem_minmax(0,1fr)]">
        {data.bars.map((b) => {
          const share = Math.max(0, Math.min(1, b.value / data.max));
          return (
            <div key={b.id} className="contents">
              <span className="text-body leading-tight text-fg">
                {b.label}
                {b.note && <span className="block text-caption text-muted">{b.note}</span>}
              </span>
              <Tooltip
                side="top"
                delay={0}
                content={
                  <>
                    <b className="block font-semibold">{b.label}</b>
                    {b.tip}
                  </>
                }
              >
                <span
                  role="img"
                  tabIndex={0}
                  aria-label={`${b.label}: ${b.display}. ${b.tip}`}
                  data-testid={`how-bar-${data.id}-${b.id}`}
                  className="flex min-w-0 items-center gap-2 rounded-md py-2 focus-ring"
                >
                  <span
                    aria-hidden
                    className={cn("block h-3 min-w-[3px] rounded-r-[4px]", b.rest ? "bg-chart-rest" : "bg-chart-bar")}
                    style={{ width: `calc(${share} * (100% - ${LABEL_ROOM}))` }}
                  />
                  <span aria-hidden className="shrink-0 font-mono text-caption text-fg">
                    {b.display}
                  </span>
                </span>
              </Tooltip>
            </div>
          );
        })}
        <span aria-hidden />
        <div aria-hidden className="flex justify-between border-t border-line pt-1.5 font-mono text-caption text-subtle" style={{ width: `calc(100% - ${LABEL_ROOM})` }}>
          {data.ticks.map((t) => (
            <span key={t}>{t}</span>
          ))}
        </div>
      </div>

      <details className="mt-4">
        <summary className="w-fit cursor-pointer rounded text-caption font-medium text-muted hover:text-fg focus-ring">Show as a table</summary>
        <div className="mt-2">
          <table className="w-full border-collapse text-caption">
            <caption className="sr-only">{data.title}</caption>
            <thead>
              <tr className="border-b border-line text-left text-muted">
                {data.columns.map((c) => (
                  <th key={c} scope="col" className="py-1.5 pr-3 font-medium">
                    {c}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {data.bars.map((b) => (
                <tr key={b.id} className="border-b border-line last:border-0">
                  <th scope="row" className="py-1.5 pr-3 text-left font-medium text-fg">
                    {b.label}
                    {b.note && ` (${b.note})`}
                  </th>
                  <td className="py-1.5 pr-3 font-mono text-fg">{b.display}</td>
                  <td className="py-1.5 text-muted">{b.tip}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
      {footer}
    </figure>
  );
}
