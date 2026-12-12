"use client";
import { LogOut, Moon, Sun, UserRound } from "lucide-react";
import { useRouter } from "next/navigation";
import type { ReactNode } from "react";
import { AppShell as Shell } from "@/components/ds/app-shell/app-shell";
import type { MenuItem } from "@/components/ds/dropdown-menu/dropdown-menu";
import { UserMenu } from "@/components/ds/user-menu/user-menu";
import { Logo } from "@/components/logo";
import { signOut } from "@/lib/auth-client";
import { setTheme, useTheme } from "@/lib/theme";
import { APP_NAV, HOME_HREF, PROFILE_HREF } from "@/lib/ui-config/nav";

export type AppShellProps = {
  user: { name: string; email: string; image?: string | null };
  /** Extra live indicators above the user menu (none by default). */
  status?: ReactNode;
  children: ReactNode;
};

/**
 * The signed-in frame: the nav from APP_NAV (src/lib/ui-config/nav.ts) and one avatar button that opens the account
 * menu (Profile, theme, Sign out). Phones get the same menu as an avatar in the top bar.
 */
export function AppShell({ user, status, children }: AppShellProps) {
  const router = useRouter();
  const theme = useTheme();

  async function onSignOut() {
    await signOut();
    router.replace("/");
    router.refresh();
  }

  const items: MenuItem[] = [
    { id: "profile", label: "Profile", icon: UserRound, href: PROFILE_HREF, testId: "user-menu-profile" },
    {
      id: "theme",
      // Says what a click does, like the public ThemeToggle.
      label: theme === "dark" ? "Switch to light theme" : "Switch to dark theme",
      icon: theme === "dark" ? Sun : Moon,
      // Reads the page, not the hook: right after hydration the hook can still hold the default.
      onSelect: () => setTheme(document.documentElement.classList.contains("dark") ? "light" : "dark"),
      testId: "user-menu-theme",
    },
    { id: "sep", type: "separator" },
    { id: "sign-out", label: "Sign out", icon: LogOut, onSelect: () => void onSignOut(), testId: "user-menu-sign-out" },
  ];

  return (
    <Shell
      nav={APP_NAV}
      brand={<Logo />}
      homeHref={HOME_HREF}
      user={
        <UserMenu
          name={user.name}
          email={user.email}
          image={user.image}
          items={items}
          side="top"
          align="start"
          testId="user-menu"
          slotProps={{ name: { "data-testid": "user-name" } }}
        />
      }
      mobileUser={null}
      mobileActions={<UserMenu name={user.name} email={user.email} image={user.image} items={items} compact testId="user-menu-mobile" />}
      status={status}
      mobileStatus={status ?? null}
    >
      {children}
    </Shell>
  );
}
