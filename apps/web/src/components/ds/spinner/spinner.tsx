import { cva, type VariantProps } from "class-variance-authority";
import { Loader2 } from "lucide-react";
import type { ComponentProps } from "react";
import { cn } from "../_internal/cn";
import { testIdAttr, type TestIdProp } from "../_internal/test-id";

export const spinnerVariants = cva("inline-block shrink-0 animate-spin motion-reduce:animate-[spin_3s_linear_infinite]", {
  variants: { size: { xs: "h-3 w-3", sm: "h-4 w-4", md: "h-5 w-5", lg: "h-8 w-8" } },
  defaultVariants: { size: "sm" },
});

export type SpinnerProps = Omit<ComponentProps<"svg">, "ref"> &
  VariantProps<typeof spinnerVariants> &
  TestIdProp & {
    /** Announced text. Omit (or pass "") when the spinner sits inside something that already says it is busy. */
    label?: string;
  };

export function Spinner({ size, label = "Loading", className, testId, ...rest }: SpinnerProps) {
  return (
    <Loader2
      role={label ? "status" : undefined}
      aria-label={label || undefined}
      aria-hidden={label ? undefined : true}
      className={cn(spinnerVariants({ size }), className)}
      {...testIdAttr(testId)}
      {...rest}
    />
  );
}
