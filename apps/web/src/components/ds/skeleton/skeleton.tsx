import { cva, type VariantProps } from "class-variance-authority";
import type { ComponentProps } from "react";
import { cn } from "../_internal/cn";
import { testIdAttr, type TestIdProp } from "../_internal/test-id";

export const skeletonVariants = cva("shimmer-surface block", {
  variants: {
    shape: {
      block: "rounded-xl",
      text: "h-3.5 rounded-md",
      circle: "aspect-square rounded-full",
      image: "aspect-square w-full rounded-2xl",
    },
  },
  defaultVariants: { shape: "block" },
});

export type SkeletonProps = ComponentProps<"span"> & VariantProps<typeof skeletonVariants> & TestIdProp;

/** A loading placeholder. Hidden from screen readers: announce loading on the container (aria-busy) instead. */
export function Skeleton({ shape, className, testId, ...rest }: SkeletonProps) {
  return <span aria-hidden className={cn(skeletonVariants({ shape }), className)} {...testIdAttr(testId)} {...rest} />;
}

/** Preset: n lines of text, the last one shorter. */
export function SkeletonText({ lines = 3, className, testId }: { lines?: number; className?: string } & TestIdProp) {
  return (
    <span className={cn("flex flex-col gap-2", className)} aria-hidden {...testIdAttr(testId)}>
      {Array.from({ length: Math.max(1, lines) }, (_, i) => (
        <Skeleton key={i} shape="text" className={i === lines - 1 && lines > 1 ? "w-3/5" : "w-full"} />
      ))}
    </span>
  );
}

/** Preset: a card with an image, a title and two lines (matches the gallery / generation card). */
export function SkeletonCard({ className, testId }: { className?: string } & TestIdProp) {
  return (
    <span className={cn("flex flex-col gap-3 rounded-2xl border border-line bg-surface p-3", className)} aria-hidden {...testIdAttr(testId)}>
      <Skeleton shape="image" />
      <Skeleton shape="text" className="w-2/3" />
      <SkeletonText lines={2} />
    </span>
  );
}
