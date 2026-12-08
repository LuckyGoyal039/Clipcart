"use client";
import { LogOut } from "lucide-react";
import { useRouter } from "next/navigation";
import type { ReactNode } from "react";
import { AppShell as Shell } from "@/components/ds/app-shell/app-shell";
import { Avatar } from "@/components/ds/avatar/avatar";
import { Button } from "@/components/ds/button/button";
import { ThemeToggle } from "@/components/ds/theme-toggle/theme-toggle";
import { Logo } from "@/components/logo";
import { signOut } from "@/lib/auth-client";
import { APP_NAV } from "@/lib/ui-config/nav";

export type AppShellProps = {
  user: { name: string; email: string };
  /** Actions under the nav links that are not pages (e.g. "Connect Google", testid nav-connect-google). */
  navFooter?: ReactNode;
  /** A live indicator above the user card and at the top of the mobile menu (e.g. "GPU worker online"). */
  status?: ReactNode;
  children: ReactNode;
};

/** The signed-in frame: nav from APP_NAV (src/lib/ui-config/nav.ts), the user card, sign out and the theme toggle. */
export function AppShell({ user, navFooter, status, children }: AppShellProps) {
  const router = useRouter();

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

  return (
    <Shell
      nav={APP_NAV}
      brand={<Logo />}
      user={card(true)}
      mobileUser={card(false)}
      mobileActions={<ThemeToggle testId="theme-toggle-mobile" />}
      navFooter={navFooter}
      status={status}
    >
      {children}
    </Shell>
  );
}
