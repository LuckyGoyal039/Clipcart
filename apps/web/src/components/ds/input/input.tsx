"use client";
import { cva, type VariantProps } from "class-variance-authority";
import type { LucideIcon } from "lucide-react";
import type { ComponentProps, ReactNode } from "react";
import { cn } from "../_internal/cn";
import { useFieldControl } from "../field/field";
import { testIdAttr, type TestIdProp } from "../_internal/test-id";

/** Shared by Input, Textarea and Select. `invalid` adds the `border-bad` class (an e2e contract). */
export const controlVariants = cva(
  "w-full rounded-xl border bg-bg-elev text-fg transition-[border-color,box-shadow] duration-fast placeholder:text-subtle focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus disabled:cursor-not-allowed disabled:bg-surface-2 disabled:text-fg-disabled",
  {
    variants: {
      size: { sm: "h-9 px-3 text-xs", md: "h-11 px-3.5 text-sm", lg: "h-12 px-4 text-[15px]" },
      invalid: { true: "border-bad", false: "border-line-control hover:border-muted" },
    },
    defaultVariants: { size: "md", invalid: false },
  },
);

export type InputProps = Omit<ComponentProps<"input">, "size"> &
  Omit<VariantProps<typeof controlVariants>, "invalid"> &
  TestIdProp & {
    /** Sets aria-invalid and the danger border. Inside a <Field error=…> this is automatic. */
    invalid?: boolean;
    leadingIcon?: LucideIcon;
    /** Content at the right end (a unit, a clear button). */
    trailing?: ReactNode;
  };

export function Input({ size, invalid, leadingIcon: Lead, trailing, className, testId, ...rest }: InputProps) {
  const field = useFieldControl(rest, invalid);
  const { invalid: isInvalid, ...wired } = field;
  const input = (
    <input
      className={cn(controlVariants({ size, invalid: isInvalid }), Lead && "pl-9", trailing ? "pr-10" : undefined, className)}
      {...testIdAttr(testId)}
      {...rest}
      {...wired}
    />
  );
  if (!Lead && !trailing) return input;
  return (
    <div className="relative">
      {Lead && <Lead aria-hidden className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted" />}
      {input}
      {trailing && <div className="absolute inset-y-0 right-2 flex items-center">{trailing}</div>}
    </div>
  );
}
