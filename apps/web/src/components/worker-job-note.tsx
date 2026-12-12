"use client";
import { AlertTriangle, Zap } from "lucide-react";
import { cn } from "@/components/ds/_internal/cn";
import { useWorkerState } from "@/hooks/use-worker-state";
import { WORKER_JOB_NOTE, WORKER_JOB_PROBLEM } from "@/lib/worker-status";

/**
 * One small line under a waiting job about the cloud GPU: "Waking the GPU, about 1-2 min" while it starts or
 * sleeps, or why nothing can start (budget used up, paused by the owner, unavailable). Nothing otherwise. Replaces
 * the shell's always-on GPU badge: the state shows only where it explains a wait.
 */
export function WorkerJobNote({ active, className }: { active: boolean; className?: string }) {
  const state = useWorkerState(active);
  const text = state ? WORKER_JOB_NOTE[state] : undefined;
  if (!state || !text) return null;
  const problem = WORKER_JOB_PROBLEM.has(state);
  const Icon = problem ? AlertTriangle : Zap;
  return (
    <p
      className={cn("flex items-start gap-1.5 text-caption", problem ? "text-warn-fg" : "text-muted", className)}
      data-testid="worker-job-note"
      data-state={state}
      role="status"
    >
      <Icon aria-hidden className={cn("mt-0.5 h-3.5 w-3.5 shrink-0", problem ? "text-warn" : "text-accent")} />
      {text}
    </p>
  );
}
