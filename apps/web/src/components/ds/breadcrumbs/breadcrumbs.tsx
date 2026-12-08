import { ChevronRight } from "lucide-react";
import Link from "next/link";
import type { ComponentProps } from "react";
import { cn } from "../_internal/cn";
import { testIdAttr, type TestIdProp } from "../_internal/test-id";

export type Crumb = { label: string; href?: string; testId?: string };

export type BreadcrumbsProps = TestIdProp & { items: Crumb[]; className?: string };

/** Where this page sits. The last item is the current page (aria-current="page", not a link). */
export function Breadcrumbs({ items, className, testId, ...rest }: BreadcrumbsProps & Omit<ComponentProps<"nav">, keyof BreadcrumbsProps>) {
  if (!items.length) return null;
  return (
    <nav aria-label="Breadcrumb" {...testIdAttr(testId)} {...rest} className={className}>
      <ol className="flex flex-wrap items-center gap-1 text-caption text-muted">
        {items.map((c, i) => {
          const last = i === items.length - 1;
          return (
            <li key={`${c.label}${i}`} className="flex min-w-0 items-center gap-1">
              {last || !c.href ? (
                <span aria-current={last ? "page" : undefined} className={cn("truncate", last && "text-fg")} data-testid={c.testId}>
                  {c.label}
                </span>
              ) : (
                <Link href={c.href} className="truncate rounded hover:text-fg focus-ring" data-testid={c.testId}>
                  {c.label}
                </Link>
              )}
              {!last && <ChevronRight aria-hidden className="h-3 w-3 shrink-0" />}
            </li>
          );
        })}
      </ol>
    </nav>
  );
}
