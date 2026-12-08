"use client";
import { useId, type ComponentProps, type ReactNode } from "react";
import { cn } from "../_internal/cn";
import { testIdAttr, type TestIdProp } from "../_internal/test-id";

export type SwitchProps = Omit<ComponentProps<"input">, "type" | "role" | "size"> &
  TestIdProp & {
    label: ReactNode;
    description?: ReactNode;
    /** Put the label before (default) or after the track. */
    labelPosition?: "start" | "end";
    size?: "sm" | "md";
    /** Error message under the label; also sets aria-invalid on the switch. */
    error?: ReactNode;
    invalid?: boolean;
  };

/**
 * On/off setting. A NATIVE checkbox with role="switch" (so Space toggles it, forms post it,
 * and `.check()` works); the track and thumb are drawn next to it.
 */
export function Switch({ label, description, labelPosition = "start", size = "md", error, invalid, className, testId, ...rest }: SwitchProps) {
  const sm = size === "sm";
  const auto = useId().replace(/:/g, "");
  const inputId = rest.id ?? `sw${auto}`;
  const descId = description ? `${inputId}-desc` : undefined;
  const errorId = error ? `${inputId}-error` : undefined;
  const describedBy = [descId, errorId, rest["aria-describedby"]].filter(Boolean).join(" ") || undefined;
  // Disabled dims the label and the track only; the description / error stay AA (they often say why).
  const off = !!rest.disabled;
  return (
    // The <label> holds only the label text, so the switch's accessible name is exactly `label`;
    // the description and error are linked with aria-describedby instead.
    <div
      className={cn(
        "flex items-center gap-3 text-sm",
        labelPosition === "start" ? "justify-between" : "flex-row-reverse justify-end",
        className,
      )}
    >
      <span className="min-w-0 space-y-0.5">
        <label htmlFor={inputId} className={cn("block cursor-pointer break-words text-fg", off && "cursor-not-allowed opacity-60")}>
          {label}
        </label>
        {description && (
          <span id={descId} className="block break-words text-caption text-muted">
            {description}
          </span>
        )}
        {error && (
          <span id={errorId} className="block break-words text-caption text-bad">
            {error}
          </span>
        )}
      </span>
      <span className={cn("relative inline-flex shrink-0", sm ? "h-4 w-7" : "h-5 w-9", off && "opacity-60")}>
        <input
          type="checkbox"
          role="switch"
          className="peer absolute inset-0 z-raised m-0 h-full w-full cursor-pointer opacity-0 disabled:cursor-not-allowed"
          {...testIdAttr(testId)}
          {...rest}
          id={inputId}
          aria-describedby={describedBy}
          aria-invalid={!!error || invalid || undefined}
        />
        {/* track */}
        <span
          aria-hidden
          className="pointer-events-none absolute inset-0 rounded-full border border-line-control bg-surface-2 transition-colors duration-fast peer-checked:border-accent peer-checked:bg-accent forced-colors:border-[CanvasText] forced-colors:peer-checked:border-[Highlight] forced-colors:peer-checked:bg-[Highlight] peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-focus"
        />
        {/* thumb */}
        <span
          aria-hidden
          className={cn(
            "pointer-events-none absolute left-0.5 top-0.5 rounded-full bg-fg shadow-sm transition-transform duration-fast ease-standard peer-checked:bg-accent-fg forced-colors:bg-[CanvasText] forced-colors:peer-checked:bg-[HighlightText]",
            sm ? "h-3 w-3 peer-checked:translate-x-3" : "h-4 w-4 peer-checked:translate-x-4",
          )}
        />
      </span>
    </div>
  );
}
