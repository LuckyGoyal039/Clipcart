import type { ComponentProps } from "react";
import { cn } from "../_internal/cn";

/** Hidden on screen, still read by screen readers. */
export function VisuallyHidden({ className, ...rest }: ComponentProps<"span">) {
  return <span className={cn("sr-only", className)} {...rest} />;
}
