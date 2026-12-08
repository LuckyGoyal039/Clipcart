import { Check, X } from "lucide-react";
import type { ReactNode } from "react";
import type { ComponentProps } from "react";
import { cn } from "../_internal/cn";
import { testIdAttr, type TestIdProp } from "../_internal/test-id";

export type Step = { id: string; label: string; description?: ReactNode; testId?: string };

export type StepperProps = TestIdProp & {
  steps: Step[];
  /** Index of the current step (0-based). Steps before it are done. */
  current: number;
  /** What is happening at `current`: still going, finished (all done), failed or canceled there. */
  state?: "active" | "done" | "failed" | "canceled";
  orientation?: "horizontal" | "vertical";
  /** Accessible name of the list. */
  label?: string;
  className?: string;
};

type S = "done" | "current" | "failed" | "canceled" | "todo";

export function stepStatus(i: number, current: number, state: StepperProps["state"] = "active"): S {
  if (state === "done") return "done";
  if (i < current) return "done";
  if (i > current) return "todo";
  if (state === "failed") return "failed";
  if (state === "canceled") return "canceled";
  return "current";
}

const SR: Record<S, string> = { done: "done", current: "in progress", failed: "failed", canceled: "canceled", todo: "not started" };

/** Generation stages (queued → loading → generating → scoring) as an ordered list with aria-current=step. */
export function Stepper({ steps, current, state = "active", orientation = "horizontal", label = "Progress", className, testId, ...rest }: StepperProps & Omit<ComponentProps<"ol">, keyof StepperProps>) {
  const vertical = orientation === "vertical";
  return (
    <ol aria-label={label} {...testIdAttr(testId)} {...rest} className={cn("flex", vertical ? "flex-col gap-3" : "flex-wrap items-center gap-x-2 gap-y-2", className)}>
      {steps.map((s, i) => {
        const st = stepStatus(i, current, state);
        return (
          <li
            key={s.id}
            aria-current={st === "current" ? "step" : undefined}
            data-state={st}
            data-testid={s.testId}
            className={cn("flex min-w-0 items-center gap-2", vertical && "items-start")}
          >
            <span
              aria-hidden
              className={cn(
                "grid h-6 w-6 shrink-0 place-items-center rounded-full border text-[11px] font-semibold",
                st === "done" && "border-ok bg-ok text-bg",
                st === "current" && "border-accent bg-accent-subtle text-accent-subtle-fg",
                st === "failed" && "border-bad bg-bad text-bg",
                st === "canceled" && "border-line-control bg-surface-2 text-muted",
                st === "todo" && "border-line-control text-muted",
              )}
            >
              {st === "done" ? <Check className="h-3.5 w-3.5" /> : st === "failed" || st === "canceled" ? <X className="h-3.5 w-3.5" /> : i + 1}
            </span>
            <span className="min-w-0">
              <span className={cn("block truncate text-sm", st === "todo" || st === "canceled" ? "text-muted" : "text-fg", st === "current" && "font-medium")}>
                {s.label}
                <span className="sr-only"> ({SR[st]})</span>
              </span>
              {s.description && vertical && <span className="block text-caption text-muted">{s.description}</span>}
            </span>
            {!vertical && i < steps.length - 1 && <span aria-hidden className={cn("mx-1 h-px w-6", st === "done" ? "bg-ok" : "bg-line-strong")} />}
          </li>
        );
      })}
    </ol>
  );
}
