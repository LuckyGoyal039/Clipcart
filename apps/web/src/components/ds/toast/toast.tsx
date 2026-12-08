"use client";
import type { CSSProperties } from "react";
import { toast, Toaster as Sonner, type ExternalToast } from "sonner";
import { useTheme } from "@/lib/theme";

type Opts = Pick<ExternalToast, "description" | "duration" | "id" | "action"> & { testId?: string };

const withTestId = ({ testId, ...o }: Opts = {}): ExternalToast => (testId ? { ...o, testId } : o);

/**
 * Show a toast. Sonner renders them in a polite live region (errors too), so they are announced
 * without stealing focus. Keep them short; anything the user must act on belongs in an Alert.
 */
export const notify = {
  success: (title: string, o?: Opts) => toast.success(title, withTestId(o)),
  error: (title: string, o?: Opts) => toast.error(title, withTestId(o)),
  info: (title: string, o?: Opts) => toast.info(title, withTestId(o)),
  warning: (title: string, o?: Opts) => toast.warning(title, withTestId(o)),
  message: (title: string, o?: Opts) => toast(title, withTestId(o)),
  /** Spinner while the promise runs, then success / error. */
  promise: <T,>(p: Promise<T>, m: { loading: string; success: string | ((v: T) => string); error: string | ((e: unknown) => string) }) =>
    toast.promise(p, m),
  dismiss: (id?: string | number) => toast.dismiss(id),
};

export type ToasterProps = {
  position?: "bottom-right" | "bottom-center" | "top-right" | "top-center";
  /** How many stay visible at once (older ones stack). */
  visibleToasts?: number;
};

/** Mount once near the root. Follows the html.dark theme and the design tokens. */
export function Toaster({ position = "bottom-right", visibleToasts = 3 }: ToasterProps) {
  const theme = useTheme();
  return (
    <Sonner
      theme={theme}
      position={position}
      visibleToasts={visibleToasts}
      closeButton
      style={{ zIndex: "var(--z-toast)" } as CSSProperties}
      toastOptions={{
        style: { background: "var(--toast-bg)", border: "1px solid var(--border-strong)", color: "var(--fg)" },
        classNames: { description: "!text-muted", closeButton: "!bg-surface-2 !text-fg !border-line-strong" },
      }}
    />
  );
}
