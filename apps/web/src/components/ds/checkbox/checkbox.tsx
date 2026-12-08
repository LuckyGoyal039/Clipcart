"use client";
import { useEffect, useRef, type ComponentProps, type ReactNode } from "react";
import { cn } from "../_internal/cn";
import { testIdAttr, type TestIdProp } from "../_internal/test-id";

export type CheckboxProps = Omit<ComponentProps<"input">, "type"> &
  TestIdProp & {
    label: ReactNode;
    description?: ReactNode;
    /** The "some but not all" state (set on the DOM node; there is no HTML attribute for it). */
    indeterminate?: boolean;
    invalid?: boolean;
  };

/**
 * A NATIVE checkbox with a label. `testId` lands on the <input> itself, so `.check()` and
 * `toBeChecked()` work on it directly (the consent checkbox contract).
 */
export function Checkbox({ label, description, indeterminate, invalid, className, testId, id, ref, ...rest }: CheckboxProps) {
  const inner = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    if (inner.current) inner.current.indeterminate = !!indeterminate;
  }, [indeterminate]);
  return (
    <label className={cn("group flex cursor-pointer items-start gap-3 text-sm has-[:disabled]:cursor-not-allowed has-[:disabled]:opacity-60", className)}>
      <input
        type="checkbox"
        id={id}
        ref={(el) => {
          inner.current = el;
          if (typeof ref === "function") ref(el);
          else if (ref) ref.current = el;
        }}
        aria-invalid={invalid || undefined}
        className={cn(
          "mt-0.5 h-4 w-4 shrink-0 cursor-pointer accent-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus",
          invalid && "outline-2 outline-bad",
        )}
        {...testIdAttr(testId)}
        {...rest}
      />
      <span className="min-w-0 space-y-0.5">
        <span className="block break-words text-fg">{label}</span>
        {description && <span className="block break-words text-caption text-muted">{description}</span>}
      </span>
    </label>
  );
}
