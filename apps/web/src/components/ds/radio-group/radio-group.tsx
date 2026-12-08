"use client";
import { useId, type ReactNode } from "react";
import { cn } from "../_internal/cn";
import { testIdAttr, type TestIdProp } from "../_internal/test-id";
import type { Option } from "../_internal/types";

export type RadioGroupProps<V extends string> = TestIdProp & {
  /** The <legend>: the group's accessible name. */
  legend: ReactNode;
  hideLegend?: boolean;
  /** Form field name (also groups the native radios for arrow-key movement). Generated if omitted. */
  name?: string;
  options: Option<V>[];
  value: V | undefined;
  onValueChange: (v: V) => void;
  /** `cards` (default): bordered cards with a description line; `list`: plain rows. */
  layout?: "cards" | "list";
  columns?: 1 | 2 | 3;
  disabled?: boolean;
  className?: string;
};

/**
 * NATIVE radios in a <fieldset>: the browser gives arrow keys, one Tab stop and form posting.
 * Use SegmentedControl for compact button pickers (the composer); use this for choices that
 * need a description.
 */
export function RadioGroup<V extends string>({
  legend,
  hideLegend,
  name,
  options,
  value,
  onValueChange,
  layout = "cards",
  columns = 1,
  disabled,
  className,
  testId,
}: RadioGroupProps<V>) {
  const auto = useId();
  const groupName = name ?? `rg${auto.replace(/:/g, "")}`;
  return (
    <fieldset disabled={disabled} className={cn("min-w-0 space-y-2", className)} {...testIdAttr(testId)}>
      <legend className={cn("mb-2 text-label uppercase text-muted", hideLegend && "sr-only")}>{legend}</legend>
      <div className={cn("grid gap-2", columns === 2 && "sm:grid-cols-2", columns === 3 && "sm:grid-cols-3")}>
        {options.map((o) => {
          const on = o.value === value;
          const Icon = o.icon;
          return (
            <label
              key={o.value}
              title={o.title}
              className={cn(
                "flex cursor-pointer items-start gap-3 text-sm transition-colors duration-fast has-[:disabled]:cursor-not-allowed has-[:disabled]:opacity-60",
                layout === "cards" && "focus-ring-within rounded-xl border p-3",
                layout === "cards" && (on ? "border-accent bg-accent-subtle forced-colors:border-[Highlight]" : "border-line-control hover:bg-surface-2"),
              )}
            >
              <input
                type="radio"
                name={groupName}
                value={o.value}
                checked={on}
                disabled={o.disabled}
                aria-label={o.ariaLabel}
                onChange={() => onValueChange(o.value)}
                className={cn("mt-0.5 h-4 w-4 shrink-0 cursor-pointer accent-accent", layout === "cards" ? "focus-visible:outline-none" : "focus-ring")}
                data-testid={o.testId}
              />
              {Icon && <Icon aria-hidden className="mt-0.5 h-4 w-4 shrink-0 text-muted" />}
              <span className="min-w-0 space-y-0.5">
                <span className="block break-words font-medium text-fg">{o.label}</span>
                {o.description && <span className="block break-words text-caption text-muted">{o.description}</span>}
              </span>
            </label>
          );
        })}
      </div>
    </fieldset>
  );
}
