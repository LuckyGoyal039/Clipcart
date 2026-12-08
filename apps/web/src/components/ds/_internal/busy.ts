import type { MouseEvent } from "react";

/**
 * Props for a button that is busy (loading). It must NOT get the native `disabled` attribute:
 * Chromium blurs a focused button the moment it becomes disabled, dropping keyboard focus to
 * <body>. Instead it is aria-disabled (Playwright's toBeDisabled() and screen readers honour it)
 * and clicks / Enter / Space are swallowed until it is idle again.
 */
export function busyButtonProps<E extends HTMLElement>(busy: boolean, onClick?: (e: MouseEvent<E>) => void) {
  return {
    "aria-disabled": busy || undefined,
    "aria-busy": busy || undefined,
    onClick: (e: MouseEvent<E>) => {
      if (busy) {
        e.preventDefault(); // also stops a type=submit button from submitting its form
        return;
      }
      onClick?.(e);
    },
  };
}
