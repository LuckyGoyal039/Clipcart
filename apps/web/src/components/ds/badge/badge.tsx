import { cva, type VariantProps } from "class-variance-authority";
import { X, type LucideIcon } from "lucide-react";
import type { ComponentProps, ReactNode } from "react";
import { cn } from "../_internal/cn";
import { testIdAttr, type TestIdProp } from "../_internal/test-id";
import { toneSoft } from "../_internal/tone";

export const badgeVariants = cva("inline-flex max-w-full items-center gap-1 border font-medium [&_svg]:shrink-0", {
  variants: {
    tone: toneSoft,
    size: { sm: "h-5 rounded-full px-2 text-[11px] [&_svg]:size-3", md: "h-6 rounded-full px-2.5 text-xs [&_svg]:size-3.5" },
    /** `square` for Tags (categories), `round` for status pills. */
    shape: { round: "", square: "rounded-md" },
  },
  defaultVariants: { tone: "neutral", size: "sm", shape: "round" },
});

export type BadgeProps = ComponentProps<"span"> &
  VariantProps<typeof badgeVariants> &
  TestIdProp & {
    icon?: LucideIcon;
    /** A small dot instead of an icon. `pulse` animates it (stops under reduced motion). */
    dot?: boolean | "pulse";
    /** Animate the icon (e.g. a spinning Loader2 for "running"). Off under reduced motion. */
    iconMotion?: "spin" | "pulse";
  };

/** A short status or count. Text uses the tone's AA colour on its subtle background. */
export function Badge({ tone, size, shape, icon: Icon, dot, iconMotion, className, children, testId, ...rest }: BadgeProps) {
  return (
    <span className={cn(badgeVariants({ tone, size, shape }), className)} {...testIdAttr(testId)} {...rest}>
      {dot && (
        <span aria-hidden className="relative inline-flex h-1.5 w-1.5">
          {dot === "pulse" && <span className="absolute inset-0 animate-ping rounded-full bg-current opacity-60 motion-reduce:hidden" />}
          <span className="relative h-1.5 w-1.5 rounded-full bg-current" />
        </span>
      )}
      {Icon && <Icon aria-hidden className={iconMotion === "spin" ? "animate-spin motion-reduce:animate-none" : iconMotion === "pulse" ? "motion-safe:animate-pulse" : undefined} />}
      <span className="truncate">{children}</span>
    </span>
  );
}

/** A category label (square corners). */
export function Tag(props: Omit<BadgeProps, "shape">) {
  return <Badge {...props} shape="square" />;
}

export type ChipProps = Omit<BadgeProps, "dot"> & {
  /** Shows a remove (×) button. Its accessible name is "Remove <removeLabel ?? text>". */
  onRemove?: () => void;
  removeLabel?: string;
  leading?: ReactNode;
};

/** A removable value (selected filter, method name). */
export function Chip({ onRemove, removeLabel, leading, children, size = "md", className, ...rest }: ChipProps) {
  const name = removeLabel ?? (typeof children === "string" ? children : "item");
  return (
    <Badge size={size} className={cn(onRemove && "pr-1", className)} {...rest}>
      {leading}
      {children}
      {onRemove && (
        <button
          type="button"
          onClick={onRemove}
          aria-label={`Remove ${name}`}
          className="-my-1 ml-0.5 grid h-5 w-5 place-items-center rounded-full hover:bg-fg/10 focus-ring"
        >
          <X aria-hidden className="size-3" />
        </button>
      )}
    </Badge>
  );
}
