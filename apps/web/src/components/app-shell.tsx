"use client";
import { KeyRound, LogOut } from "lucide-react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { Logo } from "@/components/logo";
import { ThemeToggle } from "@/components/theme-toggle";
import { WorkerStatusBadge } from "@/components/worker-status";
import { signOut } from "@/lib/auth-client";
import { cn } from "@/lib/cn";
import { activeNavId, APP_NAV, isUnder } from "@/lib/ui-config/nav";

// The items come from the nav config (the design-system AppShell reads the same config).
const NAV = APP_NAV.primary;
const SECONDARY = APP_NAV.secondary ?? [];

export function AppShell({
  user,
  googleEnabled = false,
  children,
}: {
  user: { name: string; email: string };
  /** Shows the "Google sign-in" link (to /connect-google) only when Google keys are set. */
  googleEnabled?: boolean;
  children: React.ReactNode;
}) {
  const pathname = usePathname();
  const router = useRouter();
  const activeId = activeNavId(APP_NAV, pathname);
  const active = (id: string) => id === activeId;
  const onGoogle = isUnder(pathname, "/connect-google");

  async function onSignOut() {
    await signOut();
    router.replace("/");
    router.refresh();
  }

  return (
    <div className="flex min-h-screen">
      <aside className="sticky top-0 hidden h-screen w-60 shrink-0 flex-col border-r border-line bg-bg-elev/80 px-3 py-5 backdrop-blur md:flex">
        <Link href="/" className="px-3">
          <Logo />
        </Link>
        <nav className="mt-9 space-y-1" aria-label="Main">
          {[NAV, SECONDARY].map((items, group) => (
            <div key={group} className={cn("space-y-1", group > 0 && "mt-5 border-t border-line pt-4")}>
              {items.map((n) => (
                <Link
                  key={n.href}
                  href={n.href}
                  data-testid={n.testId}
                  aria-current={active(n.id) ? "page" : undefined}
                  className={cn(
                    "group flex items-center gap-3 rounded-xl px-3 py-2.5 text-sm font-medium transition",
                    active(n.id) ? "bg-surface-2 text-fg shadow-[inset_0_0_0_1px_var(--border-strong)]" : "text-muted hover:bg-surface hover:text-fg",
                  )}
                >
                  <n.icon className={cn("h-4 w-4", active(n.id) ? "text-accent" : "text-subtle group-hover:text-muted")} />
                  {n.label}
                </Link>
              ))}
            </div>
          ))}
        </nav>
        <div className="mt-auto rounded-2xl border border-line bg-surface p-3">
          <WorkerStatusBadge className="mb-3" />
          <div className="flex items-center gap-3">
            <div className="grid h-9 w-9 shrink-0 place-items-center rounded-full bg-gradient-to-br from-accent/80 to-accent-2/70 text-sm font-semibold text-accent-fg">
              {(user.name || user.email).slice(0, 1).toUpperCase()}
            </div>
            <div className="min-w-0">
              <p className="truncate text-sm font-medium" data-testid="user-name">{user.name}</p>
              <p className="truncate text-xs text-subtle">{user.email}</p>
            </div>
          </div>
          {googleEnabled && (
            <Link
              href="/connect-google"
              data-testid="nav-connect-google"
              aria-current={onGoogle ? "page" : undefined}
              className={cn(
                "mt-3 flex h-8 items-center justify-center gap-2 rounded-lg text-xs transition",
                onGoogle
                  ? "bg-surface-2 text-fg shadow-[inset_0_0_0_1px_var(--border-strong)]"
                  : "text-muted hover:bg-surface-2 hover:text-fg",
              )}
            >
              <KeyRound className={cn("h-3.5 w-3.5", onGoogle && "text-accent")} /> Google sign-in
            </Link>
          )}
          <div className="mt-3 flex items-center gap-1">
            <button
              onClick={onSignOut}
              className="flex h-8 flex-1 items-center justify-center gap-2 rounded-lg text-xs text-muted transition hover:bg-surface-2 hover:text-fg"
            >
              <LogOut className="h-3.5 w-3.5" /> Sign out
            </button>
            <ThemeToggle className="h-8 w-8" />
          </div>
        </div>
      </aside>

      <div className="flex min-w-0 flex-1 flex-col">
        <header className="sticky top-0 z-30 flex items-center justify-between border-b border-line bg-bg/85 px-4 py-3 backdrop-blur md:hidden">
          <Logo />
          <WorkerStatusBadge testId="worker-status-mobile" compact className="max-sm:px-1.5" />
          <nav className="flex items-center gap-1">
            {[...NAV, ...SECONDARY].map((n, i) => (
              <Link
                key={n.href}
                href={n.href}
                aria-label={n.label}
                aria-current={active(n.id) ? "page" : undefined}
                className={cn(
                  "h-9 w-9 place-items-center rounded-lg",
                  // Secondary links only when the bar has room (the sidebar always has them).
                  i < NAV.length ? "grid" : "hidden sm:grid",
                  active(n.id) ? "bg-surface-2 text-accent" : "text-muted",
                )}
              >
                <n.icon className="h-4 w-4" />
              </Link>
            ))}
            {googleEnabled && (
              <Link
                href="/connect-google"
                aria-label="Google sign-in"
                aria-current={onGoogle ? "page" : undefined}
                className={cn("grid h-9 w-9 place-items-center rounded-lg", onGoogle ? "bg-surface-2 text-accent" : "text-muted")}
              >
                <KeyRound className="h-4 w-4" />
              </Link>
            )}
            <ThemeToggle testId="theme-toggle-mobile" />
            <button aria-label="Sign out" onClick={onSignOut} className="grid h-9 w-9 place-items-center rounded-lg text-muted">
              <LogOut className="h-4 w-4" />
            </button>
          </nav>
        </header>
        <main className="mx-auto w-full max-w-[1400px] flex-1 px-4 py-8 md:px-10 md:py-10">{children}</main>
      </div>
    </div>
  );
}
