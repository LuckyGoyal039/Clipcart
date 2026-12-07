"use client";
import { Toaster } from "sonner";
import { useTheme } from "@/lib/theme";

/** Sonner toasts that follow the app theme; colours come from the design tokens. */
export function ThemedToaster() {
  const theme = useTheme();
  return (
    <Toaster
      theme={theme}
      position="bottom-right"
      toastOptions={{
        style: { background: "var(--toast-bg)", border: "1px solid var(--border-strong)", color: "var(--fg)" },
      }}
    />
  );
}
