import type { LucideIcon } from "lucide-react";
import type { ReactNode, ComponentProps } from "react";
import { cn } from "../_internal/cn";
import { testIdAttr, type TestIdProp } from "../_internal/test-id";

/** What to show when a list has nothing in it. Used by Table and pages. */
export type EmptyStateConfig = {
  icon?: LucideIcon;
  title: string;
  body?: ReactNode;
  /** Usually a Button or LinkButton. */
  action?: ReactNode;
  /** Clickable suggestions (sample prompts). */
  suggestions?: { label: string; onClick: () => void }[];
};

export type EmptyStateProps = EmptyStateConfig & TestIdProp & { className?: string; size?: "sm" | "md" };

export function EmptyState({ icon: Icon, title, body, action, suggestions, size = "md", className, testId, ...rest }: EmptyStateProps & Omit<ComponentProps<"div">, keyof EmptyStateProps>) {
  return (
    <div
      className={cn(
        "flex flex-col items-center justify-center rounded-3xl border border-dashed border-line-strong bg-surface/40 text-center",
        size === "md" ? "px-6 py-16" : "px-4 py-8",
        className,
      )}
      {...testIdAttr(testId)}
      {...rest}
    >
      {Icon && (
        <div className="mb-4 grid h-14 w-14 place-items-center rounded-2xl border border-line bg-surface-2 text-accent">
          <Icon aria-hidden className="h-6 w-6" />
        </div>
      )}
      <h3 className="text-h3">{title}</h3>
      {body && <p className="mt-1.5 max-w-sm text-body text-muted">{body}</p>}
      {suggestions && suggestions.length > 0 && (
        <ul className="mt-5 flex max-w-xl flex-wrap justify-center gap-2" aria-label="Suggestions">
          {suggestions.map((s) => (
            <li key={s.label}>
              <button
                type="button"
                onClick={s.onClick}
                className="rounded-full border border-line-control px-3 py-1.5 text-xs text-muted transition-colors hover:bg-surface-2 hover:text-fg focus-ring"
              >
                {s.label}
              </button>
            </li>
          ))}
        </ul>
      )}
      {action && <div className="mt-6">{action}</div>}
    </div>
  );
}
