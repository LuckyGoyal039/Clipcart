import type { ComponentProps } from "react";
import { cn } from "../_internal/cn";
import { testIdAttr, type TestIdProp } from "../_internal/test-id";

export type KbdProps = ComponentProps<"kbd"> &
  TestIdProp & {
    /** Keys of a chord, e.g. ["Ctrl", "Enter"]. Rendered as nested <kbd>s joined by "+". */
    keys?: string[];
  };

/** A keyboard key or shortcut hint. */
export function Kbd({ keys, className, children, testId, ...rest }: KbdProps) {
  const key = "inline-flex h-5 min-w-5 items-center justify-center rounded-md border border-line-control bg-surface-2 px-1.5 font-mono text-[11px] font-medium text-muted";
  if (!keys) {
    return (
      <kbd className={cn(key, className)} {...testIdAttr(testId)} {...rest}>
        {children}
      </kbd>
    );
  }
  return (
    <kbd className={cn("inline-flex items-center gap-1", className)} {...testIdAttr(testId)} {...rest}>
      {keys.map((k, i) => (
        <span key={`${k}${i}`} className="inline-flex items-center gap-1">
          {i > 0 && (
            <span aria-hidden className="text-caption text-muted">
              +
            </span>
          )}
          <kbd className={key}>{k}</kbd>
        </span>
      ))}
    </kbd>
  );
}
