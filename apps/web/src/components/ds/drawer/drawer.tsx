"use client";
import { cva, type VariantProps } from "class-variance-authority";
import { X } from "lucide-react";
import { Dialog as D } from "radix-ui";
import type { ReactElement, ReactNode, RefObject } from "react";
import { cn } from "../_internal/cn";
import { overlayClass, useReturnFocus } from "../dialog/dialog";

export const drawerVariants = cva(
  "fixed z-modal flex flex-col border-line bg-surface-raised text-fg shadow-overlay focus-visible:outline-none",
  {
    variants: {
      side: {
        right: "inset-y-0 right-0 w-[min(28rem,calc(100vw-3rem))] border-l animate-slide-in-right",
        left: "inset-y-0 left-0 w-[min(20rem,calc(100vw-3rem))] border-r animate-slide-in-left",
        bottom: "inset-x-0 bottom-0 max-h-[85dvh] rounded-t-2xl border-t animate-slide-in-bottom",
      },
    },
    defaultVariants: { side: "right" },
  },
);

export type DrawerProps = VariantProps<typeof drawerVariants> & {
  title: ReactNode;
  hideTitle?: boolean;
  description?: ReactNode;
  trigger?: ReactElement;
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  children?: ReactNode;
  footer?: ReactNode;
  returnFocusRef?: RefObject<HTMLElement | null>;
  className?: string;
  testId?: string;
};

/** A modal panel from a screen edge (mobile nav, row details). Same focus rules as Dialog. */
export function Drawer({ title, hideTitle, description, trigger, open, defaultOpen, onOpenChange, children, footer, side, className, testId, returnFocusRef }: DrawerProps) {
  const focus = useReturnFocus(returnFocusRef, !!trigger);
  return (
    <D.Root open={open} defaultOpen={defaultOpen} onOpenChange={onOpenChange}>
      {trigger && <D.Trigger asChild>{trigger}</D.Trigger>}
      <D.Portal>
        <D.Overlay className={overlayClass} />
        <D.Content {...focus} className={cn(drawerVariants({ side }), className)} data-testid={testId} {...(description ? {} : { "aria-describedby": undefined })}>
          <div className={cn("flex items-start justify-between gap-4 border-b border-line px-5 py-4", hideTitle && "sr-only")}>
            <div className="min-w-0 space-y-1">
              <D.Title className="break-words text-h3">{title}</D.Title>
              {description && <D.Description className="text-body text-muted">{description}</D.Description>}
            </div>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4 text-body">{children}</div>
          {footer && <div className="flex flex-wrap justify-end gap-2 border-t border-line px-5 py-3">{footer}</div>}
          <D.Close aria-label="Close" className="absolute right-3 top-3 grid h-8 w-8 place-items-center rounded-lg text-muted hover:bg-surface-2 hover:text-fg focus-ring">
            <X aria-hidden className="h-4 w-4" />
          </D.Close>
        </D.Content>
      </D.Portal>
    </D.Root>
  );
}
