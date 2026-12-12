import { cva, type VariantProps } from "class-variance-authority";
import { Slot } from "radix-ui";
import type { ComponentProps, ReactNode } from "react";
import { cn } from "../_internal/cn";
import { testIdAttr, type TestIdProp } from "../_internal/test-id";

export const cardVariants = cva("rounded-2xl border bg-surface text-fg", {
  variants: {
    variant: {
      default: "border-line",
      raised: "border-line shadow-raised",
      sunken: "border-line bg-surface-sunken",
      dashed: "border-dashed border-line-strong bg-surface/40",
    },
    padding: { none: "", sm: "p-3", md: "p-5", lg: "p-6" },
    /**
     * Hover lift + focus ring for cards that are links or buttons. On hover, small text switches
     * from `subtle` to `muted` (subtle is not AA on surface-hover).
     */
    interactive: {
      true: "cursor-pointer transition-[border-color,background-color,box-shadow,transform] duration-fast ease-standard hover:border-line-strong hover:bg-surface-hover hover:[&_.text-subtle]:text-muted focus-ring",
    },
  },
  defaultVariants: { variant: "default", padding: "md" },
});

export type CardProps = ComponentProps<"div"> &
  VariantProps<typeof cardVariants> &
  TestIdProp & {
    /** Render as the child element (e.g. a next/link <Link>) and merge the card styles onto it. */
    asChild?: boolean;
  };

export function Card({ variant, padding, interactive, asChild, className, testId, ...rest }: CardProps) {
  const Comp = asChild ? Slot.Root : "div";
  // asChild usually wraps a <Link> (an inline <a>): without `block` its border and radius wrap each line of text
  // instead of the box (the broken Home "Use cases" cards). A caller's `flex`/`grid` still wins through cn().
  return <Comp className={cn(cardVariants({ variant, padding, interactive }), asChild && "block", className)} {...testIdAttr(testId)} {...rest} />;
}

/** Title row with optional actions on the right. */
export function CardHeader({ title, description, actions, className }: { title: ReactNode; description?: ReactNode; actions?: ReactNode; className?: string }) {
  return (
    <div className={cn("mb-4 flex items-start justify-between gap-3", className)}>
      <div className="min-w-0 space-y-1">
        <h3 className="break-words text-h3">{title}</h3>
        {description && <p className="text-body text-muted">{description}</p>}
      </div>
      {actions && <div className="flex shrink-0 items-center gap-2">{actions}</div>}
    </div>
  );
}

export function CardFooter({ className, ...rest }: ComponentProps<"div">) {
  return <div className={cn("mt-4 flex flex-wrap items-center justify-end gap-2 border-t border-line pt-4", className)} {...rest} />;
}
