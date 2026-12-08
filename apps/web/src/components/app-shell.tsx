"use client";
import { KeyRound, LogOut } from "lucide-react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import type { ReactNode } from "react";
import { cn } from "@/components/ds/_internal/cn";
import { AppShell as Shell } from "@/components/ds/app-shell/app-shell";
import { Avatar } from "@/components/ds/avatar/avatar";
import { Button } from "@/components/ds/button/button";
import { ThemeToggle } from "@/components/ds/theme-toggle/theme-toggle";
import { Logo } from "@/components/logo";
import { signOut } from "@/lib/auth-client";
import { APP_NAV, isUnder } from "@/lib/ui-config/nav";

export type AppShellProps = {
  user: { name: string; email: string };
  /** Shows the "Google sign-in" entry (to /connect-google) only when Google keys are set. */
  googleEnabled?: boolean;
  /** More actions under the nav links that are not pages (rendered after the Google entry). */
  navFooter?: ReactNode;
  /** A live indicator above the user card and at the top of the mobile menu (e.g. "GPU worker online"). */
  status?: ReactNode;
  children: ReactNode;
};

const GOOGLE_HREF = "/connect-google";

/** The sidebar entry for Google sign-in (testid nav-connect-google), styled like the nav links. */
function GoogleNavLink({ on, testId }: { on: boolean; testId?: string }) {
  return (
    <Link
      href={GOOGLE_HREF}
      data-testid={testId}
      aria-current={on ? "page" : undefined}
      className={cn(
        "group relative flex items-center gap-3 rounded-control px-3 py-2 text-sm font-medium transition-colors duration-fast focus-ring",
        on ? "bg-surface text-fg shadow-card ring-1 ring-line" : "text-muted hover:bg-surface-2 hover:text-fg",
      )}
    >
      <KeyRound aria-hidden className={cn("h-4 w-4", on ? "text-accent" : "text-muted group-hover:text-fg")} />
      Google sign-in
    </Link>
  );
}

/** The signed-in frame: nav from APP_NAV (src/lib/ui-config/nav.ts), the user card, sign out and the theme toggle. */
export function AppShell({ user, googleEnabled = false, navFooter, status, children }: AppShellProps) {
  const router = useRouter();
  const pathname = usePathname() ?? "/";
  const googleOn = isUnder(pathname, GOOGLE_HREF);

  async function onSignOut() {
    await signOut();
    router.replace("/");
    router.refresh();
  }

  const card = (withToggle: boolean) => (
    <div className="rounded-card border border-line bg-surface p-3 shadow-card">
      <div className="flex items-center gap-3">
        <Avatar name={user.name || user.email} size="md" decorative className="border-accent/30 bg-accent-subtle text-accent-subtle-fg" />
        <div className="min-w-0">
          <p className="truncate text-sm font-medium" data-testid="user-name">
            {user.name}
          </p>
          <p className="truncate text-caption text-muted">{user.email}</p>
        </div>
      </div>
      <div className="mt-3 flex items-center gap-1 border-t border-line pt-3">
        <Button variant="ghost" size="sm" leadingIcon={LogOut} onClick={onSignOut} className="flex-1">
          Sign out
        </Button>
        {withToggle && <ThemeToggle className="h-8 w-8" />}
      </div>
    </div>
  );

  // The sidebar copy carries the test id; the drawer copy (phones) is the same link without it.
  const footer = (inDrawer: boolean) =>
    googleEnabled || navFooter ? (
      <div className="space-y-1">
        {googleEnabled && <GoogleNavLink on={googleOn} testId={inDrawer ? undefined : "nav-connect-google"} />}
        {navFooter}
      </div>
    ) : undefined;

  return (
    <Shell
      nav={APP_NAV}
      brand={<Logo />}
      user={card(true)}
      mobileUser={card(false)}
      mobileActions={
        <>
          {googleEnabled && (
            <Link
              href={GOOGLE_HREF}
              aria-label="Google sign-in"
              title="Google sign-in"
              aria-current={googleOn ? "page" : undefined}
              className={cn(
                "grid h-9 w-9 place-items-center rounded-lg transition-colors duration-fast focus-ring",
                googleOn ? "bg-surface-2 text-accent" : "text-muted hover:bg-surface-2 hover:text-fg",
              )}
            >
              <KeyRound aria-hidden className="h-4 w-4" />
            </Link>
          )}
          <ThemeToggle testId="theme-toggle-mobile" />
        </>
      }
      navFooter={footer(false)}
      mobileNavFooter={footer(true)}
      status={status}
    >
      {children}
    </Shell>
  );
}
