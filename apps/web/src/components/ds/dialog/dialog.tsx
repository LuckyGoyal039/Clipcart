"use client";
import { cva, type VariantProps } from "class-variance-authority";
import { X } from "lucide-react";
import { Dialog as D } from "radix-ui";
import { useRef, type ReactElement, type ReactNode, type RefObject } from "react";
import { cn } from "../_internal/cn";

export const dialogVariants = cva(
  "fixed left-1/2 top-1/2 z-modal flex max-h-[calc(100dvh-2rem)] w-[calc(100vw-2rem)] -translate-x-1/2 -translate-y-1/2 flex-col rounded-2xl border border-line bg-surface-raised text-fg shadow-overlay focus-visible:outline-none animate-pop-in",
  { variants: { size: { sm: "max-w-sm", md: "max-w-lg", lg: "max-w-3xl" } }, defaultVariants: { size: "md" } },
);

/**
 * Radix returns focus to its own <Trigger> only. When a dialog is opened some other way (from a
 * menu item, a keyboard shortcut, a row click) we remember what had focus and go back to it, or to
 * `returnFocusRef` when given.
 */
export function useReturnFocus(returnFocusRef?: RefObject<HTMLElement | null>, hasTrigger?: boolean) {
  const opener = useRef<HTMLElement | null>(null);
  return {
    onOpenAutoFocus: () => {
      opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    },
    onCloseAutoFocus: (e: Event) => {
      const target = returnFocusRef?.current ?? (hasTrigger ? null : opener.current);
      if (target?.isConnected) {
        e.preventDefault();
        target.focus();
      }
    },
  };
}

export const overlayClass = "fixed inset-0 z-overlay bg-overlay animate-fade-in";

export type DialogProps = VariantProps<typeof dialogVariants> & {
  /** Required: every dialog needs a name. Use `hideTitle` to keep it for screen readers only. */
  title: ReactNode;
  hideTitle?: boolean;
  description?: ReactNode;
  /** Optional element that opens the dialog (otherwise control it with open/onOpenChange). */
  trigger?: ReactElement;
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  children?: ReactNode;
  /** Buttons row at the bottom (right-aligned). */
  footer?: ReactNode;
  /** Hide the × button (keep Esc). */
  hideClose?: boolean;
  /** Where focus goes on close when there is no `trigger` (default: whatever had focus before opening). */
  returnFocusRef?: RefObject<HTMLElement | null>;
  className?: string;
  testId?: string;
};

/** Modal dialog: focus is trapped inside, Esc closes, focus returns to the trigger, the page behind is inert. */
export function Dialog({ title, hideTitle, description, trigger, open, defaultOpen, onOpenChange, children, footer, hideClose, size, className, testId, returnFocusRef }: DialogProps) {
  const focus = useReturnFocus(returnFocusRef, !!trigger);
  return (
    <D.Root open={open} defaultOpen={defaultOpen} onOpenChange={onOpenChange}>
      {trigger && <D.Trigger asChild>{trigger}</D.Trigger>}
      <D.Portal>
        <D.Overlay className={overlayClass} />
        <D.Content {...focus} className={cn(dialogVariants({ size }), className)} data-testid={testId} {...(description ? {} : { "aria-describedby": undefined })}>
          <div className={cn("flex items-start justify-between gap-4 px-5 pt-5", hideTitle && "sr-only")}>
            <div className="min-w-0 space-y-1">
              <D.Title className="break-words text-h3">{title}</D.Title>
              {description && <D.Description className="text-body text-muted">{description}</D.Description>}
            </div>
          </div>
          {hideTitle && description && <D.Description className="sr-only">{description}</D.Description>}
          <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4 text-body">{children}</div>
          {footer && <div className="flex flex-wrap justify-end gap-2 border-t border-line px-5 py-3">{footer}</div>}
          {!hideClose && (
            <D.Close
              aria-label="Close"
              className="absolute right-3 top-3 grid h-8 w-8 place-items-center rounded-lg text-muted transition-colors hover:bg-surface-2 hover:text-fg focus-ring"
            >
              <X aria-hidden className="h-4 w-4" />
            </D.Close>
          )}
        </D.Content>
      </D.Portal>
    </D.Root>
  );
}

/** Closes the surrounding Dialog or Drawer when clicked (wrap a Button). */
export function DialogClose({ children }: { children: ReactElement }) {
  return <D.Close asChild>{children}</D.Close>;
}
