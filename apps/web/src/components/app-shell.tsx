"use client";
import { LogOut, Moon, Sun, UserPlus, UserRound } from "lucide-react";
import { useRouter } from "next/navigation";
import type { ReactNode } from "react";
import { AppShell as Shell } from "@/components/ds/app-shell/app-shell";
import type { MenuItem } from "@/components/ds/dropdown-menu/dropdown-menu";
import { UserMenu } from "@/components/ds/user-menu/user-menu";
import { GuestBanner, GuestProvider } from "@/components/guest";
import { Logo } from "@/components/logo";
import { clearScriptDrafts } from "@/hooks/use-script-draft";
import { clearStoryDrafts } from "@/hooks/use-storyboard";
import { signOut } from "@/lib/auth-client";
import { setTheme, useTheme } from "@/lib/theme";
import { GUEST_COPY, SIGN_UP_HREF } from "@/lib/ui-config/guest";
import { APP_NAV, HOME_HREF, PROFILE_HREF } from "@/lib/ui-config/nav";

export type AppShellProps = {
  user: { name: string; email: string; image?: string | null };
  /** A guest ("Try it free"): the sign-up banner on every page, and "Sign up" instead of Profile in the menu. */
  guest?: boolean;
  /** Extra live indicators above the user menu (none by default). */
  status?: ReactNode;
  children: ReactNode;
};

/**
 * The signed-in frame: the nav from APP_NAV (src/lib/ui-config/nav.ts) and one avatar button that opens the account
 * menu (Profile, theme, Sign out). Phones get the same menu as an avatar in the top bar.
 */
export function AppShell({ user, guest = false, status, children }: AppShellProps) {
  const router = useRouter();
  const theme = useTheme();

  async function onSignOut() {
    await signOut();
    clearStoryDrafts(); // the /story draft is per user and must not outlive the session on a shared browser
    clearScriptDrafts(); // the same for the "New video" story draft
    router.replace("/");
    router.refresh();
  }

  const items: MenuItem[] = [
    guest
      ? { id: "sign-up", label: GUEST_COPY.signUp, icon: UserPlus, href: SIGN_UP_HREF, testId: "user-menu-sign-up" }
      : { id: "profile", label: "Profile", icon: UserRound, href: PROFILE_HREF, testId: "user-menu-profile" },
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

  // A guest's placeholder email (Better Auth makes one up) is never shown.
  const name = guest ? GUEST_COPY.menuName : user.name;
  const email = guest ? GUEST_COPY.menuSubtitle : user.email;

  return (
    <Shell
      nav={APP_NAV}
      brand={<Logo />}
      homeHref={HOME_HREF}
      user={
        <UserMenu
          name={name}
          email={email}
          image={user.image}
          items={items}
          side="top"
          align="start"
          testId="user-menu"
          slotProps={{ name: { "data-testid": "user-name" } }}
        />
      }
      mobileUser={null}
      mobileActions={<UserMenu name={name} email={email} image={user.image} items={items} compact testId="user-menu-mobile" />}
      status={status}
      mobileStatus={status ?? null}
    >
      <GuestProvider guest={guest}>
        {guest && <GuestBanner />}
        {children}
      </GuestProvider>
    </Shell>
  );
}
