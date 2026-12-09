"use client";
import { ArrowDown, ArrowUp, ChevronsUpDown } from "lucide-react";
import Link from "next/link";
import { useMemo, useState, type ComponentProps, type ReactNode } from "react";
import { cn } from "../_internal/cn";
import { Alert } from "../alert/alert";
import { Button } from "../button/button";
import { EmptyState, type EmptyStateConfig } from "../empty-state/empty-state";
import { Skeleton } from "../skeleton/skeleton";
import { testIdAttr, type TestIdProp } from "../_internal/test-id";
import { ariaSort, nextSort, sortRows, type SortDirection, type SortState, type SortValue } from "./sort";

export type { SortState } from "./sort";

export type Column<T> = {
  id: string;
  header: ReactNode;
  cell: (row: T, index: number) => ReactNode;
  /** Makes the column sortable. Return null for "no value" (always sorted last). */
  sortValue?: (row: T) => SortValue;
  /** First direction when this column is clicked (default: desc for numeric, asc otherwise). */
  firstDirection?: SortDirection;
  align?: "start" | "end";
  /** Right-aligned tabular numbers. */
  numeric?: boolean;
  /** Stays visible on horizontal scroll (rank column). */
  sticky?: boolean;
  hideBelow?: "sm" | "md" | "lg";
  /** Label used by the mobile card layout when `header` is not plain text. */
  mobileLabel?: string;
  className?: string;
};

export type TableProps<T> = TestIdProp & {
  rows?: T[];
  columns: Column<T>[];
  rowKey: (row: T) => string;
  /** Required: the table's accessible name (can be visually hidden with `hideCaption`). */
  caption: string;
  hideCaption?: boolean;
  state?: "loading" | "error" | "ready";
  error?: { message: string; onRetry?: () => void };
  empty?: EmptyStateConfig;
  /** Uncontrolled initial sort. */
  defaultSort?: SortState;
  /** Controlled sort (e.g. synced to the URL). */
  sort?: SortState;
  onSortChange?: (s: SortState) => void;
  /** Makes each row a link (the first cell holds a real <a>; the whole row is clickable). */
  rowHref?: (row: T) => string;
  /** Below md: `scroll` keeps the table in a focusable scroll region; `cards` shows one card per row. */
  mobile?: "scroll" | "cards";
  loadingRows?: number;
  rowTestId?: (row: T) => string;
  className?: string;
};

const hideClass = { sm: "hidden sm:table-cell", md: "hidden md:table-cell", lg: "hidden lg:table-cell" } as const;

function textOf(node: ReactNode): string | undefined {
  return typeof node === "string" || typeof node === "number" ? String(node) : undefined;
}

export function Table<T>({
  rows = [],
  columns,
  rowKey,
  caption,
  hideCaption,
  state = "ready",
  error,
  empty,
  defaultSort,
  sort: sortProp,
  onSortChange,
  rowHref,
  mobile = "scroll",
  loadingRows = 5,
  rowTestId,
  className,
  testId,
  ...rest
}: TableProps<T> & Omit<ComponentProps<"div">, keyof TableProps<T>>) {
  const [innerSort, setInnerSort] = useState<SortState | undefined>(defaultSort);
  const sort = sortProp ?? innerSort;
  const sorted = useMemo(() => {
    const col = sort && columns.find((c) => c.id === sort.columnId);
    return col?.sortValue ? sortRows(rows, col.sortValue, sort!.direction) : rows;
  }, [rows, columns, sort]);

  const setSort = (c: Column<T>) => {
    const next = nextSort(sort, c.id, c.firstDirection ?? (c.numeric ? "desc" : "asc"));
    if (sortProp === undefined) setInnerSort(next);
    onSortChange?.(next);
  };

  if (state === "error") {
    return (
      <div {...testIdAttr(testId)} {...rest} className={className}>
        <Alert
          tone="bad"
          title={`Couldn't load ${caption.toLowerCase()}`}
          actions={error?.onRetry && <Button size="sm" variant="secondary" onClick={error.onRetry}>Retry</Button>}
        >
          {error?.message ?? "Something went wrong."}
        </Alert>
      </div>
    );
  }
  if (state === "ready" && rows.length === 0) {
    return (
      <div {...testIdAttr(testId)} {...rest} className={className}>
        <EmptyState size="sm" title={empty?.title ?? `No ${caption.toLowerCase()} yet`} {...empty} />
      </div>
    );
  }

  const loading = state === "loading";
  // The stretched row link must sit in a cell that is NOT position:sticky: a sticky cell becomes the
  // containing block of the link's ::after, which would then cover only that cell.
  const linkCol = Math.max(0, columns.findIndex((c) => !c.sticky));
  const alignOf = (c: Column<T>) => (c.align === "end" || (c.numeric && c.align !== "start") ? "text-right" : "text-left");
  const cellBase = (c: Column<T>) =>
    cn("px-3 py-2.5", alignOf(c), c.numeric && "font-mono tabular-nums", c.hideBelow && hideClass[c.hideBelow], c.sticky && "sticky left-0 z-raised bg-inherit", c.className);

  const table = (
    <table className={cn("w-full border-collapse text-sm", mobile === "cards" && "hidden md:table")} aria-busy={loading || undefined}>
      <caption className={cn("pb-3 text-left text-h3", hideCaption && "sr-only")}>{caption}</caption>
      <thead className="text-label uppercase text-muted">
        <tr className="border-b border-line">
          {columns.map((c) => (
            <th key={c.id} scope="col" aria-sort={c.sortValue ? ariaSort(sort, c.id) : undefined} className={cn(cellBase(c), "bg-bg font-medium")}>
              {c.sortValue ? (
                <button
                  type="button"
                  onClick={() => setSort(c)}
                  className={cn("-mx-1 inline-flex items-center gap-1 rounded px-1 uppercase hover:text-fg focus-ring", alignOf(c) === "text-right" && "flex-row-reverse")}
                >
                  {c.header}
                  {sort?.columnId === c.id ? (
                    sort.direction === "asc" ? <ArrowUp aria-hidden className="h-3 w-3" /> : <ArrowDown aria-hidden className="h-3 w-3" />
                  ) : (
                    <ChevronsUpDown aria-hidden className="h-3 w-3 opacity-60" />
                  )}
                </button>
              ) : (
                c.header
              )}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {loading
          ? Array.from({ length: loadingRows }, (_, i) => (
              <tr key={i} className="border-b border-line">
                {columns.map((c) => (
                  <td key={c.id} className={cellBase(c)}>
                    <Skeleton shape="text" className="w-full max-w-32" />
                  </td>
                ))}
              </tr>
            ))
          : sorted.map((row, i) => {
              const href = rowHref?.(row);
              return (
                <tr
                  key={rowKey(row)}
                  data-testid={rowTestId?.(row)}
                  className={cn(
                    "border-b border-line bg-bg transition-colors duration-fast hover:bg-surface-hover hover:[&_.text-subtle]:text-muted focus-within:[&_.text-subtle]:text-muted",
                    href && "relative cursor-pointer focus-within:bg-surface-hover",
                  )}
                >
                  {columns.map((c, ci) => (
                    <td key={c.id} className={cellBase(c)}>
                      {href && ci === linkCol ? (
                        // Stretched link: one real <a> per row, the ::after covers the whole row
                        // (z-raised so it also covers the sticky cells, which are z-raised too and earlier).
                        <Link href={href} className="after:absolute after:inset-0 after:z-raised focus-visible:outline-none">
                          {c.cell(row, i)}
                        </Link>
                      ) : (
                        c.cell(row, i)
                      )}
                    </td>
                  ))}
                </tr>
              );
            })}
      </tbody>
    </table>
  );

  return (
    <div {...testIdAttr(testId)} {...rest} className={className}>
      <div
        role="region"
        aria-label={caption}
        tabIndex={0}
        className={cn("overflow-x-auto rounded-xl focus-ring", rowHref && "[&_tr:has(a:focus-visible)]:outline-2 [&_tr:has(a:focus-visible)]:outline-focus", mobile === "cards" && "hidden md:block")}
      >
        {table}
      </div>
      {mobile === "cards" && (
        <ul className="space-y-3 md:hidden" aria-label={caption} aria-busy={loading || undefined}>
          {(loading ? [] : sorted).map((row, i) => {
            const href = rowHref?.(row);
            return (
              <li key={rowKey(row)} className="relative rounded-2xl border border-line bg-surface p-4">
                <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-sm">
                  {columns.map((c, ci) => (
                    <div key={c.id} className="contents">
                      <dt className="text-caption text-muted">{c.mobileLabel ?? textOf(c.header) ?? c.id}</dt>
                      <dd className={cn("min-w-0 break-words", c.numeric && "font-mono tabular-nums")}>
                        {href && ci === 0 ? (
                          <Link href={href} className="after:absolute after:inset-0 after:rounded-2xl focus-ring">
                            {c.cell(row, i)}
                          </Link>
                        ) : (
                          c.cell(row, i)
                        )}
                      </dd>
                    </div>
                  ))}
                </dl>
              </li>
            );
          })}
          {loading && (
            <li>
              <Skeleton className="h-28 w-full" />
            </li>
          )}
        </ul>
      )}
    </div>
  );
}
