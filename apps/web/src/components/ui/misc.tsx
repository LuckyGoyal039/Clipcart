import { cn } from "@/lib/cn";
import type { ComponentProps, ReactNode } from "react";

export function Skeleton({ className, ...p }: ComponentProps<"div">) {
  return <div className={cn("shimmer rounded-xl", className)} {...p} />;
}

export function Card({ className, ...p }: ComponentProps<"div">) {
  return <div className={cn("rounded-2xl border border-line bg-surface", className)} {...p} />;
}

export function Badge({
  tone = "neutral",
  className,
  ...p
}: ComponentProps<"span"> & { tone?: "neutral" | "ok" | "warn" | "bad" | "info" | "accent" }) {
  const tones = {
    neutral: "bg-white/5 text-muted border-white/10",
    ok: "bg-ok/12 text-ok border-ok/25",
    warn: "bg-warn/12 text-warn border-warn/25",
    bad: "bg-bad/12 text-bad border-bad/25",
    info: "bg-info/12 text-info border-info/25",
    accent: "bg-accent/12 text-accent border-accent/30",
  };
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium leading-4 backdrop-blur-md",
        tones[tone],
        className,
      )}
      {...p}
    />
  );
}

export function EmptyState({
  icon,
  title,
  body,
  action,
  className,
}: {
  icon: ReactNode;
  title: string;
  body: string;
  action?: ReactNode;
  className?: string;
}) {
  return (
    <div
      className={cn(
        "flex flex-col items-center justify-center rounded-3xl border border-dashed border-line-strong bg-surface/40 px-6 py-16 text-center",
        className,
      )}
    >
      <div className="mb-4 grid h-14 w-14 place-items-center rounded-2xl border border-line bg-surface-2 text-accent">{icon}</div>
      <h3 className="text-lg font-semibold">{title}</h3>
      <p className="mt-1.5 max-w-sm text-sm text-muted">{body}</p>
      {action && <div className="mt-6">{action}</div>}
    </div>
  );
}

export function PageHeader({ title, subtitle, actions }: { title: string; subtitle?: string; actions?: ReactNode }) {
  return (
    <div className="mb-8 flex flex-wrap items-end justify-between gap-4">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight md:text-3xl">{title}</h1>
        {subtitle && <p className="mt-1.5 text-sm text-muted">{subtitle}</p>}
      </div>
      {actions && <div className="flex items-center gap-2">{actions}</div>}
    </div>
  );
}
