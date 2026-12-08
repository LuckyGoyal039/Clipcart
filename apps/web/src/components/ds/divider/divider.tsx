import type { ComponentProps, ReactNode } from "react";
import { cn } from "../_internal/cn";
import { testIdAttr, type TestIdProp } from "../_internal/test-id";

export type DividerProps = Omit<ComponentProps<"div">, "children"> &
  TestIdProp & {
    orientation?: "horizontal" | "vertical";
    /** Text in the middle ("or"). */
    label?: ReactNode;
    /** Purely visual (default) or a real separator for screen readers. */
    decorative?: boolean;
  };

export function Divider({ orientation = "horizontal", label, decorative = true, className, testId, ...rest }: DividerProps) {
  const a11y = decorative ? { "aria-hidden": true } : { role: "separator", "aria-orientation": orientation };
  if (orientation === "vertical") {
    return <div className={cn("w-px self-stretch bg-line", className)} {...a11y} {...testIdAttr(testId)} {...rest} />;
  }
  if (label) {
    return (
      <div className={cn("flex items-center gap-3 text-caption text-muted", className)} {...testIdAttr(testId)} {...rest}>
        <span className="h-px flex-1 bg-line" aria-hidden />
        <span>{label}</span>
        <span className="h-px flex-1 bg-line" aria-hidden />
      </div>
    );
  }
  return <div className={cn("h-px w-full bg-line", className)} {...a11y} {...testIdAttr(testId)} {...rest} />;
}
