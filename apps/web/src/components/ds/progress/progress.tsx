import { cva, type VariantProps } from "class-variance-authority";
import type { ReactNode } from "react";
import type { ComponentProps } from "react";
import { cn } from "../_internal/cn";
import { testIdAttr, type TestIdProp } from "../_internal/test-id";
import { toneFill } from "../_internal/tone";
import type { SlotProps } from "../_internal/types";

export const progressVariants = cva("relative w-full overflow-hidden rounded-full bg-surface-2 ring-1 ring-inset ring-line", {
  variants: { size: { xs: "h-1", sm: "h-1.5", md: "h-2.5" } },
  defaultVariants: { size: "sm" },
});

export type ProgressProps = VariantProps<typeof progressVariants> &
  TestIdProp & {
    /** 0..max. Omit (undefined) for an indeterminate bar. */
    value?: number;
    max?: number;
    /** Accessible name (required: a progressbar needs one). */
    label: string;
    /** Visible caption under the bar ("Step 2 of 3 · 12s"). */
    caption?: ReactNode;
    tone?: "accent" | "ok" | "warn" | "bad" | "info";
    showLabel?: boolean;
    className?: string;
  } & SlotProps<"bar">;

/** role=progressbar with aria-valuenow (omitted when indeterminate). */
export function Progress({ value, max = 100, label, caption, tone = "accent", size, showLabel, className, testId, slotProps, ...rest }: ProgressProps & Omit<ComponentProps<"div">, keyof ProgressProps>) {
  const determinate = typeof value === "number" && Number.isFinite(value);
  const pct = determinate ? Math.max(0, Math.min(100, (value! / (max || 1)) * 100)) : 0;
  return (
    <div {...testIdAttr(testId)} {...rest} className={cn("space-y-1.5", className)}>
      {showLabel && (
        <div className="flex justify-between text-caption text-muted">
          <span>{label}</span>
          {determinate && <span className="font-mono tabular-nums">{Math.round(pct)}%</span>}
        </div>
      )}
      <div
        role="progressbar"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={max}
        aria-valuenow={determinate ? Math.min(max, Math.max(0, value!)) : undefined}
        className={cn(progressVariants({ size }), slotProps?.bar?.className)}
        data-testid={slotProps?.bar?.["data-testid"]}
      >
        <div
          className={cn(
            "h-full rounded-full",
            toneFill[tone],
            determinate ? "transition-[width] duration-slow ease-standard" : "w-full origin-left animate-indeterminate motion-reduce:w-1/3 motion-reduce:animate-none",
          )}
          style={determinate ? { width: `${pct}%` } : undefined}
        />
      </div>
      {caption && <p className="text-caption text-muted">{caption}</p>}
    </div>
  );
}
