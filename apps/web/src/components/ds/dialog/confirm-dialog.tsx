"use client";
import { AlertDialog as A } from "radix-ui";
import { useState, type ReactElement, type ReactNode } from "react";
import { cn } from "../_internal/cn";
import { buttonVariants } from "../button/button";
import { Spinner } from "../spinner/spinner";
import { dialogVariants, overlayClass, useReturnFocus } from "./dialog";

export type ConfirmDialogProps = {
  title: ReactNode;
  description?: ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
  /** `danger` paints the confirm button red (delete, discard). */
  tone?: "default" | "danger";
  /** May return a promise: the confirm button shows a spinner and the dialog stays open until it settles. */
  onConfirm: () => void | Promise<void>;
  trigger?: ReactElement;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  testId?: string;
};

/**
 * Asks before something destructive (role=alertdialog, focus starts on Cancel).
 * Note for the app: deletes still use native confirm() until the e2e spec that reads that dialog
 * moves too (see FINAL-PLAN, E2-2).
 */
export function ConfirmDialog({
  title,
  description,
  confirmLabel = "Confirm",
  cancelLabel = "Cancel",
  tone = "default",
  onConfirm,
  trigger,
  open,
  onOpenChange,
  testId,
}: ConfirmDialogProps) {
  const [inner, setInner] = useState(false);
  const [busy, setBusy] = useState(false);
  const isOpen = open ?? inner;
  const focus = useReturnFocus(undefined, !!trigger);
  const setOpen = (o: boolean) => {
    if (busy) return;
    setInner(o);
    onOpenChange?.(o);
  };
  return (
    <A.Root open={isOpen} onOpenChange={setOpen}>
      {trigger && <A.Trigger asChild>{trigger}</A.Trigger>}
      <A.Portal>
        <A.Overlay className={overlayClass} />
        <A.Content {...focus} className={cn(dialogVariants({ size: "sm" }), "gap-4 p-5")} data-testid={testId} {...(description ? {} : { "aria-describedby": undefined })}>
          <div className="space-y-1.5">
            <A.Title className="break-words text-h3">{title}</A.Title>
            {description && <A.Description className="text-body text-muted">{description}</A.Description>}
          </div>
          <div className="flex flex-wrap justify-end gap-2">
            <A.Cancel className={buttonVariants({ variant: "secondary", size: "md" })} disabled={busy}>
              {cancelLabel}
            </A.Cancel>
            <button
              type="button"
              aria-busy={busy || undefined}
              disabled={busy}
              className={buttonVariants({ variant: tone === "danger" ? "danger" : "primary", size: "md" })}
              onClick={async () => {
                setBusy(true);
                try {
                  await onConfirm();
                  setBusy(false);
                  setOpen(false);
                } catch {
                  setBusy(false);
                }
              }}
            >
              {busy && <Spinner label="" />}
              {confirmLabel}
            </button>
          </div>
        </A.Content>
      </A.Portal>
    </A.Root>
  );
}
