"use client";
import { useEffect, useState } from "react";
import { cn } from "@/components/ds/_internal/cn";
import { Badge } from "@/components/ds/badge/badge";
import type { WorkerStatus } from "@/lib/api-types";
import { WORKER_STATUS_LABEL, WORKER_STATUS_TITLE, type WorkerState } from "@/lib/worker-status";

const POLL_MS = 60_000;

const TONE: Record<WorkerState, "ok" | "info" | "warn" | "neutral" | "accent"> = {
  online: "ok",
  busy: "info",
  starting: "info",
  paused: "warn",
  offline: "neutral",
  on_demand: "accent",
  warm: "ok",
  paused_budget: "warn",
  paused_owner: "warn",
  unavailable: "warn",
};

const DOT: Record<WorkerState, string> = {
  online: "bg-ok",
  busy: "bg-info motion-safe:animate-pulse",
  starting: "bg-info motion-safe:animate-pulse",
  paused: "bg-warn",
  offline: "bg-subtle",
  on_demand: "bg-accent",
  warm: "bg-ok",
  paused_budget: "bg-warn",
  paused_owner: "bg-warn",
  unavailable: "bg-warn",
};

/**
 * The cloud GPU badge ("Cloud GPU on demand / starting / busy / ready", or why it is paused). Polls every 60 s, and not at all while the tab is hidden.
 * `compact`: below 640 px only the coloured dot shows (the label stays for screen readers and the tooltip).
 */
export function WorkerStatusBadge({
  className,
  testId = "worker-status",
  compact = false,
}: {
  className?: string;
  testId?: string;
  compact?: boolean;
}) {
  const [state, setState] = useState<WorkerState | null>(null);

  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function poll() {
      if (timer) clearTimeout(timer);
      if (!document.hidden) {
        try {
          const res = await fetch("/api/v1/worker-status", { cache: "no-store" });
          if (res.ok) {
            const body = (await res.json()) as WorkerStatus;
            if (alive) setState(body.state);
          }
        } catch {
          /* keep the last known state */
        }
      }
      if (alive) timer = setTimeout(poll, POLL_MS);
    }
    const onVisible = () => {
      if (!document.hidden) void poll();
    };
    void poll();
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      alive = false;
      if (timer) clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, []);

  if (!state) return null;
  return (
    <Badge
      tone={TONE[state]}
      size="md"
      className={className}
      title={WORKER_STATUS_TITLE[state]}
      testId={testId}
      data-state={state}
      role="status"
      aria-label={WORKER_STATUS_LABEL[state]}
    >
      <span aria-hidden className={cn("mr-1.5 inline-block h-1.5 w-1.5 rounded-pill align-middle", compact && "max-sm:mr-0 max-sm:h-2 max-sm:w-2", DOT[state])} />
      <span className={cn(compact && "max-sm:sr-only")}>{WORKER_STATUS_LABEL[state]}</span>
    </Badge>
  );
}
