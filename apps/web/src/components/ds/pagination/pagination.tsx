"use client";
import { ChevronLeft, ChevronRight } from "lucide-react";
import type { ComponentProps } from "react";
import { cn } from "../_internal/cn";
import { Button } from "../button/button";
import { testIdAttr, type TestIdProp } from "../_internal/test-id";
import { pageWindow } from "./page-window";

export type PaginationProps = TestIdProp & {
  page: number;
  pageCount: number;
  onPageChange: (page: number) => void;
  siblings?: number;
  /** Accessible name of the nav landmark. */
  label?: string;
  className?: string;
};

/** Numbered pages with Previous / Next. The current page has aria-current="page". */
export function Pagination({ page, pageCount, onPageChange, siblings = 1, label = "Pagination", className, testId, ...rest }: PaginationProps & Omit<ComponentProps<"nav">, keyof PaginationProps>) {
  if (pageCount <= 1) return null;
  const cur = Math.min(Math.max(1, page), pageCount);
  const item = "inline-grid h-9 min-w-9 place-items-center rounded-lg px-2 text-sm font-mono tabular-nums transition-colors focus-ring";
  return (
    <nav aria-label={label} {...testIdAttr(testId)} {...rest} className={cn("flex items-center justify-center gap-1", className)}>
      <Button variant="ghost" size="sm" leadingIcon={ChevronLeft} disabled={cur <= 1} onClick={() => onPageChange(cur - 1)} aria-label="Previous page">
        <span className="hidden sm:inline">Previous</span>
      </Button>
      <ul className="flex items-center gap-1">
        {pageWindow(cur, pageCount, siblings).map((p, i) =>
          p === "gap" ? (
            <li key={`gap${i}`} aria-hidden className="px-1 text-muted">
              …
            </li>
          ) : (
            <li key={p}>
              <button
                type="button"
                aria-label={`Page ${p}`}
                aria-current={p === cur ? "page" : undefined}
                onClick={() => p !== cur && onPageChange(p)}
                className={cn(item, p === cur ? "bg-accent-subtle text-accent-subtle-fg" : "text-muted hover:bg-surface-2 hover:text-fg")}
              >
                {p}
              </button>
            </li>
          ),
        )}
      </ul>
      <Button variant="ghost" size="sm" trailingIcon={ChevronRight} disabled={cur >= pageCount} onClick={() => onPageChange(cur + 1)} aria-label="Next page">
        <span className="hidden sm:inline">Next</span>
      </Button>
    </nav>
  );
}

export type LoadMoreProps = TestIdProp & {
  /** Items shown so far, and the total when known. */
  shown: number;
  total?: number;
  hasMore: boolean;
  loading?: boolean;
  onLoadMore: () => void;
  noun?: string;
  className?: string;
};

/** "Load more" for cursor-paged lists (the gallery). The count line is a polite live region. */
export function LoadMore({ shown, total, hasMore, loading, onLoadMore, noun = "items", className, testId, ...rest }: LoadMoreProps & Omit<ComponentProps<"div">, keyof LoadMoreProps>) {
  return (
    <div {...testIdAttr(testId)} {...rest} className={cn("flex flex-col items-center gap-2", className)}>
      <p aria-live="polite" className="text-caption text-muted">
        Showing {shown}
        {total != null ? ` of ${total}` : ""} {noun}
      </p>
      {hasMore && (
        <Button variant="secondary" loading={loading} onClick={onLoadMore}>
          Load more
        </Button>
      )}
    </div>
  );
}
