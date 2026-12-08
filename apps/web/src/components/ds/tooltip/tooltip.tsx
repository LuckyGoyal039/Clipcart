"use client";
import { Tooltip as T } from "radix-ui";
import type { ReactElement, ReactNode } from "react";
import { cn } from "../_internal/cn";

export type TooltipProps = {
  /** Supplementary text. Never put the only copy of important information here (touch users never see it). */
  content: ReactNode;
  /** One focusable element (a Button, IconButton, link). */
  children: ReactElement;
  side?: "top" | "right" | "bottom" | "left";
  align?: "start" | "center" | "end";
  delay?: number;
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  className?: string;
  testId?: string;
};

/** Hover/focus hint. Esc closes it; it is linked to the trigger with aria-describedby. */
export function Tooltip({ content, children, side = "top", align = "center", delay = 300, open, defaultOpen, onOpenChange, className, testId }: TooltipProps) {
  return (
    <T.Provider delayDuration={delay} skipDelayDuration={200}>
      <T.Root open={open} defaultOpen={defaultOpen} onOpenChange={onOpenChange}>
        <T.Trigger asChild>{children}</T.Trigger>
        <T.Portal>
          <T.Content
            side={side}
            align={align}
            sideOffset={6}
            collisionPadding={8}
            data-testid={testId}
            className={cn(
              "z-tooltip max-w-xs rounded-lg bg-fg px-2.5 py-1.5 text-caption text-fg-inverse shadow-overlay animate-fade-in",
              className,
            )}
          >
            {content}
            <T.Arrow className="fill-fg" width={10} height={5} />
          </T.Content>
        </T.Portal>
      </T.Root>
    </T.Provider>
  );
}
