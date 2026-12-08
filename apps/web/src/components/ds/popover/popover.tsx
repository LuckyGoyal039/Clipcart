"use client";
import { Popover as P } from "radix-ui";
import type { ReactElement, ReactNode } from "react";
import { cn } from "../_internal/cn";

export type PopoverProps = {
  /** One focusable element that opens the popover. */
  trigger: ReactElement;
  /** Accessible name of the popover panel (it is a non-modal dialog). */
  label: string;
  children: ReactNode;
  side?: "top" | "right" | "bottom" | "left";
  align?: "start" | "center" | "end";
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  className?: string;
  testId?: string;
};

/** A small panel anchored to its trigger. Esc or an outside click closes it; focus returns to the trigger. */
export function Popover({ trigger, label, children, side = "bottom", align = "start", open, defaultOpen, onOpenChange, className, testId }: PopoverProps) {
  return (
    <P.Root open={open} defaultOpen={defaultOpen} onOpenChange={onOpenChange}>
      <P.Trigger asChild>{trigger}</P.Trigger>
      <P.Portal>
        <P.Content
          side={side}
          align={align}
          sideOffset={6}
          collisionPadding={8}
          aria-label={label}
          data-testid={testId}
          className={cn(
            "z-popover w-72 max-w-[calc(100vw-2rem)] rounded-2xl border border-line bg-surface-raised p-4 text-body text-fg shadow-overlay focus-visible:outline-2 focus-visible:outline-focus animate-pop-in",
            className,
          )}
        >
          {children}
        </P.Content>
      </P.Portal>
    </P.Root>
  );
}
