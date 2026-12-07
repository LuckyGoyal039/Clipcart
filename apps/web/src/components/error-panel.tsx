"use client";
import { AlertTriangle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ApiProblem } from "@/lib/api";

export function ErrorPanel({ error, onRetry }: { error: Error; onRetry?: () => void }) {
  const p = error instanceof ApiProblem ? error.problem : null;
  return (
    <div className="flex flex-col items-center rounded-3xl border border-bad/25 bg-bad/5 px-6 py-12 text-center" role="alert">
      <AlertTriangle className="h-6 w-6 text-bad" />
      <h3 className="mt-3 font-semibold">{p?.title ?? "Something went wrong"}</h3>
      <p className="mt-1 max-w-md text-sm text-muted">{p?.detail ?? error.message}</p>
      {p && (
        <p className="mt-2 font-mono text-[11px] text-subtle">
          {p.code} · {p.requestId}
        </p>
      )}
      {onRetry && (
        <Button variant="secondary" size="sm" className="mt-5" onClick={onRetry}>
          Try again
        </Button>
      )}
    </div>
  );
}
