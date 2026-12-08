import type { LucideIcon } from "lucide-react";
import type { ReactNode, ComponentProps } from "react";
import { cn } from "../_internal/cn";
import { testIdAttr, type TestIdProp } from "../_internal/test-id";

export type StatProps = TestIdProp & {
  label: string;
  value: ReactNode;
  /** Small line under the value ("of 50 today", "p10 0.41"). */
  hint?: ReactNode;
  icon?: LucideIcon;
  /** Change vs a previous value. `good` decides the colour, not the sign. */
  delta?: { value: string; good: boolean };
  className?: string;
};

/** A labelled number (KPI tile). Uses <dl> semantics so label and value are read together. */
export function Stat({ label, value, hint, icon: Icon, delta, className, testId, ...rest }: StatProps & Omit<ComponentProps<"dl">, keyof StatProps>) {
  return (
    <dl {...testIdAttr(testId)} {...rest} className={cn("min-w-0 rounded-2xl border border-line bg-surface p-4", className)}>
      <dt className="flex items-center gap-1.5 text-label uppercase text-muted">
        {Icon && <Icon aria-hidden className="h-3.5 w-3.5" />}
        {label}
      </dt>
      <dd className="mt-2 flex flex-wrap items-baseline gap-2">
        <span className="break-all font-mono text-h2 tabular-nums">{value}</span>
        {delta && <span className={cn("font-mono text-caption", delta.good ? "text-ok" : "text-bad")}>{delta.value}</span>}
      </dd>
      {hint && <dd className="mt-1 text-caption text-muted">{hint}</dd>}
    </dl>
  );
}

/** A row of Stats that wraps on small screens. */
export function StatRow({ className, ...rest }: ComponentProps<"div">) {
  return <div {...rest} className={cn("grid grid-cols-2 gap-3 md:grid-cols-4", className)} />;
}
