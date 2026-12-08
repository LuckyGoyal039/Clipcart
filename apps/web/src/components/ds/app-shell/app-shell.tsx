"use client";
import { Menu } from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useState, type ReactNode } from "react";
import type { ComponentProps } from "react";
import { cn } from "../_internal/cn";
import { activeNavId, type NavConfig, type NavItem } from "@/lib/ui-config/nav";
import { Drawer } from "../drawer/drawer";
import { IconButton } from "../icon-button/icon-button";
import { testIdAttr, type TestIdProp } from "../_internal/test-id";

export type AppShellProps = TestIdProp & {
  nav: NavConfig;
  /** Logo / wordmark, linked to `homeHref`. */
  brand: ReactNode;
  homeHref?: string;
  /** Bottom of the sidebar (user name, sign out, theme toggle). Also shown in the mobile drawer. */
  user?: ReactNode;
  /** Right side of the mobile top bar, OUTSIDE the drawer (e.g. `theme-toggle-mobile`). */
  mobileActions?: ReactNode;
  /** Optional sticky header above the content on desktop. */
  header?: ReactNode;
  /** Overrides usePathname() (stories, tests). */
  pathname?: string;
  children: ReactNode;
  className?: string;
};

function NavLinks({ items, active, onNavigate }: { items: NavItem[]; active: string | null; onNavigate?: () => void }) {
  return (
    <ul className="space-y-1">
      {items.map((n) => {
        const on = n.id === active;
        const Icon = n.icon;
        return (
          <li key={n.id}>
            <Link
              href={n.href}
              onClick={onNavigate}
              aria-current={on ? "page" : undefined}
              data-testid={n.testId}
              className={cn(
                "group flex items-center gap-3 rounded-xl px-3 py-2 text-sm transition-colors duration-fast focus-ring",
                on ? "bg-surface-2 text-fg shadow-[inset_0_0_0_1px_var(--border-strong)]" : "text-muted hover:bg-surface hover:text-fg",
              )}
            >
              <Icon aria-hidden className={cn("h-4 w-4", on ? "text-accent" : "text-muted group-hover:text-fg")} />
              {n.label}
            </Link>
          </li>
        );
      })}
    </ul>
  );
}

/**
 * The signed-in frame: a sidebar from NavConfig on md+, a top bar with a menu Drawer below md.
 * Includes a "Skip to content" link.
 */
export function AppShell({ nav, brand, homeHref = "/", user, mobileActions, header, pathname: pathProp, children, className, testId, ...rest }: AppShellProps & Omit<ComponentProps<"div">, keyof AppShellProps>) {
  const routerPath = usePathname();
  const pathname = pathProp ?? routerPath ?? "/";
  const active = activeNavId(nav, pathname);
  const [open, setOpen] = useState(false);

  const sections = (onNavigate?: () => void) => (
    <>
      <NavLinks items={nav.primary} active={active} onNavigate={onNavigate} />
      {nav.secondary && nav.secondary.length > 0 && (
        <div className="mt-6 border-t border-line pt-4">
          <NavLinks items={nav.secondary} active={active} onNavigate={onNavigate} />
        </div>
      )}
    </>
  );

  return (
    <div {...testIdAttr(testId)} {...rest} className={cn("min-h-dvh bg-bg text-fg md:flex", className)}>
      <a
        href="#main"
        className="sr-only z-toast rounded-lg bg-surface px-3 py-2 text-sm focus:not-sr-only focus:fixed focus:left-3 focus:top-3 focus-ring"
      >
        Skip to content
      </a>

      <aside className="sticky top-0 hidden h-dvh w-60 shrink-0 flex-col border-r border-line bg-bg-elev px-3 py-5 md:flex">
        <Link href={homeHref} className="rounded-lg px-3 focus-ring">
          {brand}
        </Link>
        <nav aria-label="Main" className="mt-9 flex-1">
          {sections()}
        </nav>
        {user && <div className="border-t border-line pt-4">{user}</div>}
      </aside>

      <div className="sticky top-0 z-header flex h-14 items-center justify-between gap-2 border-b border-line bg-bg-elev/90 px-4 backdrop-blur md:hidden">
        <Link href={homeHref} className="rounded-lg focus-ring">
          {brand}
        </Link>
        <div className="flex items-center gap-1">
          {mobileActions}
          <Drawer
            side="left"
            title="Menu"
            hideTitle
            open={open}
            onOpenChange={setOpen}
            trigger={<IconButton icon={Menu} label="Open menu" />}
          >
            <nav aria-label="Main">{sections(() => setOpen(false))}</nav>
            {user && <div className="mt-6 border-t border-line pt-4">{user}</div>}
          </Drawer>
        </div>
      </div>

      <div className="min-w-0 flex-1">
        {header && <div className="sticky top-0 z-header hidden border-b border-line bg-bg/90 backdrop-blur md:block">{header}</div>}
        <main id="main" tabIndex={-1} className="mx-auto w-full max-w-6xl px-page-x py-8 focus:outline-none">
          {children}
        </main>
      </div>
    </div>
  );
}
