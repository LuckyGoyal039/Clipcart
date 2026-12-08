import { cva, type VariantProps } from "class-variance-authority";
import type { ComponentProps } from "react";
import { cn } from "../_internal/cn";
import { testIdAttr, type TestIdProp } from "../_internal/test-id";

export const mediaGridVariants = cva("grid", {
  variants: {
    /** Columns at the widest breakpoint; narrower screens step down. */
    columns: {
      2: "grid-cols-1 sm:grid-cols-2",
      3: "grid-cols-1 sm:grid-cols-2 lg:grid-cols-3",
      4: "grid-cols-2 md:grid-cols-3 xl:grid-cols-4",
      6: "grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-6",
    },
    gap: { sm: "gap-2", md: "gap-4", lg: "gap-6" },
  },
  defaultVariants: { columns: 4, gap: "md" },
});

export type MediaGridProps = ComponentProps<"ul"> & VariantProps<typeof mediaGridVariants> & TestIdProp;

/** A uniform responsive grid (a list, so screen readers announce the count). Children should be <li>. */
export function MediaGrid({ columns, gap, className, testId, ...rest }: MediaGridProps) {
  return <ul role="list" className={cn(mediaGridVariants({ columns, gap }), className)} {...testIdAttr(testId)} {...rest} />;
}
