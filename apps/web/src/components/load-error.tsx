"use client";
import { RotateCcw } from "lucide-react";
import { Alert } from "@/components/ds/alert/alert";
import { Button } from "@/components/ds/button/button";
import { ApiProblem } from "@/lib/api";

/** A page or panel that failed to load: the server's title and detail, its code and request id, and Try again. */
export function LoadError({ error, onRetry }: { error: Error; onRetry?: () => void }) {
  const p = error instanceof ApiProblem ? error.problem : null;
  return (
    <Alert
      tone="bad"
      title={p?.title ?? "Something went wrong"}
      actions={
        onRetry && (
          <Button variant="secondary" size="sm" leadingIcon={RotateCcw} onClick={onRetry}>
            Try again
          </Button>
        )
      }
    >
      <p>{p?.detail ?? error.message}</p>
      {p && (
        <p className="mt-1 font-mono text-caption">
          {p.code} · {p.requestId}
        </p>
      )}
    </Alert>
  );
}
