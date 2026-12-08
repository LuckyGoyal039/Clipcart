import type { ReactNode } from "react";
import type { ComponentProps } from "react";
import { cn } from "../_internal/cn";
import { Breadcrumbs, type Crumb } from "../breadcrumbs/breadcrumbs";
import { testIdAttr, type TestIdProp } from "../_internal/test-id";

export type PageHeaderProps = TestIdProp & {
  title: ReactNode;
  subtitle?: ReactNode;
  /** Small line above the title. */
  eyebrow?: ReactNode;
  breadcrumbs?: Crumb[];
  /** Buttons on the right (wrap under the title on small screens). */
  actions?: ReactNode;
  className?: string;
};

/** The page's <h1> with optional breadcrumbs and actions. One per page. */
export function PageHeader({ title, subtitle, eyebrow, breadcrumbs, actions, className, testId, ...rest }: PageHeaderProps & Omit<ComponentProps<"header">, keyof PageHeaderProps>) {
  return (
    <header {...testIdAttr(testId)} {...rest} className={cn("mb-8 space-y-3", className)}>
      {breadcrumbs && <Breadcrumbs items={breadcrumbs} />}
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div className="min-w-0 space-y-1.5">
          {eyebrow && <p className="text-label uppercase text-accent">{eyebrow}</p>}
          <h1 className="break-words text-h2 md:text-h1">{title}</h1>
          {subtitle && <p className="max-w-2xl text-body text-muted">{subtitle}</p>}
        </div>
        {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
      </div>
    </header>
  );
}
