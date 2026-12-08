"use client";
import type { ComponentProps, ReactNode } from "react";
import { cn } from "../_internal/cn";
import { testIdAttr, type TestIdProp } from "../_internal/test-id";

export type SwitchProps = Omit<ComponentProps<"input">, "type" | "role" | "size"> &
  TestIdProp & {
    label: ReactNode;
    description?: ReactNode;
    /** Put the label before (default) or after the track. */
    labelPosition?: "start" | "end";
    size?: "sm" | "md";
  };

/**
 * On/off setting. A NATIVE checkbox with role="switch" (so Space toggles it, forms post it,
 * and `.check()` works); the track and thumb are drawn next to it.
 */
export function Switch({ label, description, labelPosition = "start", size = "md", className, testId, ...rest }: SwitchProps) {
  const sm = size === "sm";
  return (
    <label
      className={cn(
        "flex cursor-pointer items-center gap-3 text-sm has-[:disabled]:cursor-not-allowed has-[:disabled]:opacity-60",
        labelPosition === "start" ? "justify-between" : "flex-row-reverse justify-end",
        className,
      )}
    >
      <span className="min-w-0 space-y-0.5">
        <span className="block break-words text-fg">{label}</span>
        {description && <span className="block break-words text-caption text-muted">{description}</span>}
      </span>
      <span className={cn("relative inline-flex shrink-0", sm ? "h-4 w-7" : "h-5 w-9")}>
        <input
          type="checkbox"
          role="switch"
          className="peer absolute inset-0 z-raised m-0 h-full w-full cursor-pointer opacity-0 disabled:cursor-not-allowed"
          {...testIdAttr(testId)}
          {...rest}
        />
        {/* track */}
        <span
          aria-hidden
          className="pointer-events-none absolute inset-0 rounded-full border border-line-control bg-surface-2 transition-colors duration-fast peer-checked:border-accent peer-checked:bg-accent peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-focus"
        />
        {/* thumb */}
        <span
          aria-hidden
          className={cn(
            "pointer-events-none absolute left-0.5 top-0.5 rounded-full bg-fg shadow-sm transition-transform duration-fast ease-standard peer-checked:bg-accent-fg",
            sm ? "h-3 w-3 peer-checked:translate-x-3" : "h-4 w-4 peer-checked:translate-x-4",
          )}
        />
      </span>
    </label>
  );
}
