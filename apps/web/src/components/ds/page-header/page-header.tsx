import type { ReactNode } from "react";
import type { ComponentProps } from "react";
import { cn } from "../_internal/cn";
import { Breadcrumbs, type Crumb } from "../breadcrumbs/breadcrumbs";
import { testIdAttr, type TestIdProp } from "../_internal/test-id";
import type { SlotProps } from "../_internal/types";

export type PageHeaderProps = TestIdProp &
  SlotProps<"title"> & {
    title: ReactNode;
    subtitle?: ReactNode;
    /** Small line above the title. */
    eyebrow?: ReactNode;
    breadcrumbs?: Crumb[];
    /** Buttons on the right (wrap under the title on small screens). */
    actions?: ReactNode;
    /** A picture before the title block (a character's cover photo, an avatar). */
    leading?: ReactNode;
    /** Extra content under the subtitle (a row of badges). */
    meta?: ReactNode;
    className?: string;
  };

/** The page's <h1> with optional breadcrumbs, a leading picture, a meta row and actions. One per page. */
export function PageHeader({
  title,
  subtitle,
  eyebrow,
  breadcrumbs,
  actions,
  leading,
  meta,
  className,
  slotProps,
  testId,
  ...rest
}: PageHeaderProps & Omit<ComponentProps<"header">, keyof PageHeaderProps>) {
  const text = (
    <div className="min-w-0 space-y-1.5">
      {eyebrow && <p className="text-label uppercase text-accent">{eyebrow}</p>}
      <h1 className={cn("break-words text-h2 md:text-h1", slotProps?.title?.className)} data-testid={slotProps?.title?.["data-testid"]}>
        {title}
      </h1>
      {subtitle && <p className="max-w-2xl text-body text-muted">{subtitle}</p>}
      {meta && <div className="pt-1">{meta}</div>}
    </div>
  );
  return (
    <header {...testIdAttr(testId)} {...rest} className={cn("mb-8 space-y-3", className)}>
      {breadcrumbs && <Breadcrumbs items={breadcrumbs} />}
      <div className="flex flex-wrap items-end justify-between gap-4">
        {leading ? (
          <div className="flex min-w-0 flex-1 basis-72 items-start gap-4">
            <div className="shrink-0">{leading}</div>
            {text}
          </div>
        ) : (
          text
        )}
        {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
      </div>
    </header>
  );
}
