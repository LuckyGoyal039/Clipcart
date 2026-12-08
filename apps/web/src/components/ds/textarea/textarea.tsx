"use client";
import type { ComponentProps } from "react";
import { cn } from "../_internal/cn";
import { useFieldControl } from "../field/field";
import { controlVariants } from "../input/input";
import { testIdAttr, type TestIdProp } from "../_internal/test-id";

export type TextareaProps = ComponentProps<"textarea"> &
  TestIdProp & {
    invalid?: boolean;
    /** `none` (default) keeps the height fixed; `vertical` lets the user drag it taller. */
    resize?: "none" | "vertical";
  };

export function Textarea({ invalid, resize = "none", className, testId, rows = 3, ...rest }: TextareaProps) {
  const { invalid: isInvalid, ...wired } = useFieldControl(rest, invalid);
  return (
    <textarea
      rows={rows}
      className={cn(
        controlVariants({ invalid: isInvalid }),
        "h-auto py-2.5 leading-relaxed",
        resize === "none" ? "resize-none" : "resize-y",
        className,
      )}
      {...testIdAttr(testId)}
      {...rest}
      {...wired}
    />
  );
}
