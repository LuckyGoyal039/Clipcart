import type { ReactNode } from "react";

/** Story-only layout helpers. */
export function Row({ children, label }: { children: ReactNode; label?: string }) {
  return (
    <div className="flex flex-wrap items-center gap-3">
      {label && <span className="w-24 shrink-0 font-mono text-caption text-muted">{label}</span>}
      {children}
    </div>
  );
}

export function Stack({ children, gap = "gap-4" }: { children: ReactNode; gap?: string }) {
  return <div className={`flex flex-col ${gap}`}>{children}</div>;
}

export const isDark = () => document.documentElement.classList.contains("dark");

/** Long unbroken text for overflow states. */
export const LONG = "Supercalifragilisticexpialidocious_".repeat(6);
