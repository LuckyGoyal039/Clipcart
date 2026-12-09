import Link from "next/link";
import type { ReactNode } from "react";
import type { ComponentProps } from "react";
import { cn } from "../_internal/cn";
import { testIdAttr, type TestIdProp } from "../_internal/test-id";

export type FooterLink = { label: string; href: string; external?: boolean };

export type FooterProps = TestIdProp & {
  brand?: ReactNode;
  links?: FooterLink[];
  /** Small print on the right ("Built by …", a year). */
  note?: ReactNode;
  className?: string;
};

export function Footer({ brand, links = [], note, className, testId, ...rest }: FooterProps & Omit<ComponentProps<"footer">, keyof FooterProps>) {
  return (
    <footer {...testIdAttr(testId)} {...rest} className={cn("border-t border-line px-page-x py-8 text-caption text-muted", className)}>
      <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-3">{brand}</div>
        {links.length > 0 && (
          <nav aria-label="Footer">
            <ul className="flex flex-wrap gap-x-5 gap-y-2">
              {links.map((l) => (
                <li key={l.href}>
                  <Link
                    href={l.href}
                    className="rounded hover:text-fg focus-ring"
                    {...(l.external ? { target: "_blank", rel: "noopener noreferrer" } : {})}
                  >
                    {l.label}
                    {l.external && <span className="sr-only"> (opens in a new tab)</span>}
                  </Link>
                </li>
              ))}
            </ul>
          </nav>
        )}
        {note && <div>{note}</div>}
      </div>
    </footer>
  );
}
