"use client";
import { Moon, Sun } from "lucide-react";
import { cn } from "../_internal/cn";
import { setTheme, useTheme } from "@/lib/theme";
import { testIdAttr } from "../_internal/test-id";

export type ThemeToggleProps = { className?: string; testId?: string };

/**
 * Sun / moon button. The icon is picked by CSS (`dark:`), not state, so it is right on the first
 * paint before hydration. The label says what a click does: "Switch to dark/light theme".
 */
export function ThemeToggle({ className, testId = "theme-toggle" }: ThemeToggleProps) {
  const theme = useTheme();
  const label = `Switch to ${theme === "dark" ? "light" : "dark"} theme`;
  return (
    <button
      type="button"
      onClick={() => setTheme(document.documentElement.classList.contains("dark") ? "light" : "dark")}
      aria-label={label}
      title={label}
      className={cn("grid h-9 w-9 shrink-0 place-items-center rounded-lg text-muted transition-colors duration-fast hover:bg-surface-2 hover:text-fg focus-ring", className)}
      {...testIdAttr(testId)}
    >
      <Moon className="h-4 w-4 dark:hidden" aria-hidden />
      <Sun className="hidden h-4 w-4 dark:block" aria-hidden />
    </button>
  );
}
