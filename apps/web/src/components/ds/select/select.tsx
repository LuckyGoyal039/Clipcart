"use client";
import { ChevronDown } from "lucide-react";
import type { ComponentProps } from "react";
import { cn } from "../_internal/cn";
import { useFieldControl } from "../field/field";
import { controlVariants } from "../input/input";
import { testIdAttr, type TestIdProp } from "../_internal/test-id";
import type { Option } from "../_internal/types";

export type SelectOption = Omit<Option<string | number>, "label" | "icon" | "description"> & { label: string };

export type SelectProps = Omit<ComponentProps<"select">, "size" | "children"> &
  TestIdProp & {
    /** Native <option>s. Values are compared as strings, like the DOM does. */
    options: SelectOption[];
    /** Adds a first, disabled, empty option. */
    placeholder?: string;
    size?: "sm" | "md" | "lg";
    invalid?: boolean;
  };

/**
 * A NATIVE <select> (not a custom listbox): Playwright's `getByLabel(…).selectOption()`, mobile
 * pickers, form posts and screen readers all get the real thing. Only the chrome is styled.
 */
export function Select({ options, placeholder, size, invalid, className, testId, ...rest }: SelectProps) {
  const { invalid: isInvalid, ...wired } = useFieldControl(rest, invalid);
  return (
    <div className={cn("relative", className)}>
      <select
        className={cn(controlVariants({ size, invalid: isInvalid }), "cursor-pointer appearance-none pr-9")}
        {...testIdAttr(testId)}
        {...rest}
        {...wired}
      >
        {placeholder && (
          <option value="" disabled>
            {placeholder}
          </option>
        )}
        {options.map((o) => (
          <option key={String(o.value)} value={o.value} disabled={o.disabled} title={o.title} aria-label={o.ariaLabel} data-testid={o.testId}>
            {o.label}
          </option>
        ))}
      </select>
      <ChevronDown aria-hidden className="pointer-events-none absolute right-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted" />
    </div>
  );
}
