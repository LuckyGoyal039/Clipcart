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
  /** Bottom of the sidebar (e.g. a UserMenu). Also shown in the mobile drawer. */
  user?: ReactNode;
  /** What the mobile drawer shows for the user (defaults to `user`; `null` hides it, e.g. when the top bar has its own menu). */
  mobileUser?: ReactNode;
  /** Right side of the mobile top bar, OUTSIDE the drawer (e.g. the account menu). */
  mobileActions?: ReactNode;
  /** Under the nav links: extra actions that are not pages (e.g. "Connect Google"). */
  navFooter?: ReactNode;
  /** What the mobile drawer shows under the links (defaults to `navFooter`; e.g. the same links without test ids). */
  mobileNavFooter?: ReactNode;
  /** A small live status above the user card (e.g. "GPU worker online"). Also at the top of the mobile drawer. */
  status?: ReactNode;
  /** What the mobile drawer shows as the status (defaults to `status`; `null` hides it, e.g. when the top bar has its own). */
  mobileStatus?: ReactNode;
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
                "group relative flex items-center gap-3 rounded-control px-3 py-2 text-sm font-medium transition-colors duration-fast focus-ring",
                on ? "bg-surface text-fg shadow-card ring-1 ring-line hover:bg-surface-2" : "text-muted hover:bg-surface-2 hover:text-fg",
              )}
            >
              {on && <span aria-hidden className="absolute inset-y-2 -left-3 w-1 rounded-r-full bg-accent" />}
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
 * Includes a "Skip to content" link. Slots: `navFooter` (actions under the links), `status` (a live
 * indicator above the user card), `user`, `mobileActions` and an optional desktop `header`.
 */
export function AppShell({
  nav,
  brand,
  homeHref = "/",
  user,
  mobileUser,
  mobileActions,
  navFooter,
  mobileNavFooter,
  status,
  mobileStatus,
  header,
  pathname: pathProp,
  children,
  className,
  testId,
  ...rest
}: AppShellProps & Omit<ComponentProps<"div">, keyof AppShellProps>) {
  const routerPath = usePathname();
  const pathname = pathProp ?? routerPath ?? "/";
  const active = activeNavId(nav, pathname);
  const [open, setOpen] = useState(false);

  const sections = (onNavigate?: () => void, footer: ReactNode = navFooter) => (
    <>
      <NavLinks items={nav.primary} active={active} onNavigate={onNavigate} />
      {nav.secondary && nav.secondary.length > 0 && (
        <div className="mt-4 border-t border-line pt-4">
          <NavLinks items={nav.secondary} active={active} onNavigate={onNavigate} />
        </div>
      )}
      {footer && (
        // A link in the footer closes the mobile drawer like the nav links do.
        <div className="mt-6 border-t border-line pt-4" onClick={onNavigate ? (e) => (e.target as Element).closest("a") && onNavigate() : undefined}>
          {footer}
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

      {/* The column paints the sidebar colour down the whole page; the aside inside sticks to the viewport. */}
      <div className="hidden w-64 shrink-0 border-r border-line bg-bg-elev md:block">
        <aside aria-label="Sidebar" className="sticky top-0 flex h-dvh flex-col px-4 py-5">
          <Link href={homeHref} className="self-start rounded-lg px-2 focus-ring">
            {brand}
          </Link>
          <nav aria-label="Main" className="mt-6 flex-1 overflow-y-auto px-1">
            {sections()}
          </nav>
          {(status || user) && (
            <div className="space-y-3 border-t border-line pt-3">
              {status}
              {user}
            </div>
          )}
        </aside>
      </div>

      <header className="sticky top-0 z-header flex h-14 items-center justify-between gap-2 border-b border-line bg-bg-elev/90 px-4 backdrop-blur md:hidden">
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
            {(mobileStatus !== undefined ? mobileStatus : status) && <div className="mb-4">{mobileStatus !== undefined ? mobileStatus : status}</div>}
            <nav aria-label="Main">{sections(() => setOpen(false), mobileNavFooter ?? navFooter)}</nav>
            {(mobileUser !== undefined ? mobileUser : user) && (
              <div className="mt-6 border-t border-line pt-4">{mobileUser !== undefined ? mobileUser : user}</div>
            )}
          </Drawer>
        </div>
      </header>

      <div className="min-w-0 flex-1">
        {header && <div className="sticky top-0 z-header hidden border-b border-line bg-bg/90 backdrop-blur md:block">{header}</div>}
        <main id="main" tabIndex={-1} className="mx-auto w-full max-w-7xl px-page-x py-5 focus:outline-none md:px-8 md:py-7">
          {children}
        </main>
      </div>
    </div>
  );
}
