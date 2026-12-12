import { ArrowDown, ArrowRight, CornerDownLeft, type LucideIcon } from "lucide-react";
import type { ComponentProps, ReactNode } from "react";
import { cn } from "../_internal/cn";
import { testIdAttr, type TestIdProp } from "../_internal/test-id";
import { Badge } from "../badge/badge";

export type FlowStep = {
  /** Stable id (used for the step's label id, so keep it unique within one diagram). */
  id: string;
  title: string;
  detail?: ReactNode;
  icon?: LucideIcon;
  /** Small chips under the detail ("L4 GPU", "CPU"). */
  tags?: string[];
};

export type FlowDiagramProps = TestIdProp & {
  /** The diagram's accessible name (the ordered list is named by it). */
  label: string;
  steps: FlowStep[];
  /** A closing line under the boxes for the trip back to the start ("Results go back to the browser"). */
  returnNote?: ReactNode;
  /** Prefix for the step label ids when one page shows two diagrams. */
  idPrefix?: string;
  className?: string;
};

/**
 * Boxes and arrows in plain HTML: an ordered list, so screen readers hear the steps in order with
 * their names. Lays out in a row when its container is at least 64rem wide, and stacks with down
 * arrows below that (phones, narrow columns). Arrows are decorative.
 */
export function FlowDiagram({
  label,
  steps,
  returnNote,
  idPrefix = "flow",
  className,
  testId,
  ...rest
}: FlowDiagramProps & Omit<ComponentProps<"figure">, keyof FlowDiagramProps>) {
  return (
    <figure {...testIdAttr(testId)} {...rest} className={cn("@container m-0", className)}>
      <ol aria-label={label} className="flex flex-col @5xl:flex-row">
        {steps.map((s, i) => {
          const titleId = `${idPrefix}-${s.id}-title`;
          const last = i === steps.length - 1;
          const tags = s.tags ?? [];
          const Icon = s.icon;
          return (
            <li key={s.id} aria-labelledby={titleId} className="flex min-w-0 flex-col items-center @5xl:flex-1 @5xl:flex-row @5xl:items-stretch">
              <div className="flex w-full min-w-0 flex-col gap-2 rounded-2xl border border-line bg-surface p-4 shadow-raised">
                <div className="flex items-center gap-2.5">
                  {Icon ? (
                    <span aria-hidden className="grid h-9 w-9 shrink-0 place-items-center rounded-control bg-accent-subtle text-accent-subtle-fg">
                      <Icon className="h-4.5 w-4.5" />
                    </span>
                  ) : (
                    <span aria-hidden className="grid h-7 w-7 shrink-0 place-items-center rounded-pill bg-surface-2 font-mono text-caption text-muted">
                      {i + 1}
                    </span>
                  )}
                  <p id={titleId} className="min-w-0 break-words text-body font-medium text-fg">
                    {s.title}
                  </p>
                </div>
                {s.detail && <p className="break-words text-caption text-muted">{s.detail}</p>}
                {tags.length > 0 && (
                  <p className="mt-auto flex flex-wrap gap-1.5 pt-1">
                    <span className="sr-only">Runs on: </span>
                    {tags.map((t, k) => (
                      <Badge key={t} size="sm">
                        {t}
                        {k < tags.length - 1 && <span className="sr-only">,</span>}
                      </Badge>
                    ))}
                  </p>
                )}
              </div>
              {!last && (
                <span aria-hidden className="grid shrink-0 place-items-center py-1.5 text-subtle @5xl:px-1.5 @5xl:py-0">
                  <ArrowDown className="h-5 w-5 @5xl:hidden" />
                  <ArrowRight className="hidden h-5 w-5 @5xl:block" />
                </span>
              )}
            </li>
          );
        })}
      </ol>
      {returnNote && (
        <figcaption className="mt-3 flex items-start gap-2 rounded-2xl border border-dashed border-line-strong bg-surface/40 px-4 py-3 text-caption text-muted">
          <CornerDownLeft aria-hidden className="mt-0.5 h-4 w-4 shrink-0 text-accent" />
          <span>{returnNote}</span>
        </figcaption>
      )}
    </figure>
  );
}
