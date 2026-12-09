import { ArrowRight } from "lucide-react";
import Link from "next/link";
import { LinkButton } from "@/components/ds/link-button/link-button";
import { ThemeToggle } from "@/components/ds/theme-toggle/theme-toggle";
import { Logo } from "@/components/logo";
import { cn } from "@/components/ds/_internal/cn";
import { activeNavId, PUBLIC_NAV } from "@/lib/ui-config/nav";

/** Header for public pages (no login): logo, the public nav config, theme toggle, studio link. */
export function PublicHeader({ pathname }: { pathname: string }) {
  const active = activeNavId(PUBLIC_NAV, pathname);
  return (
    <header className="sticky top-0 z-header border-b border-line bg-bg/85 backdrop-blur">
      <div className="mx-auto flex h-14 max-w-7xl items-center justify-between gap-3 px-page-x">
        <Link href="/" className="rounded-lg focus-ring" aria-label="ClipCart home">
          <Logo />
        </Link>
        <nav aria-label="Main" className="flex items-center gap-1">
          {PUBLIC_NAV.primary.map((n) => (
            <Link
              key={n.id}
              href={n.href}
              data-testid={n.testId}
              aria-current={n.id === active ? "page" : undefined}
              className={cn(
                "hidden items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-sm transition-colors duration-fast focus-ring sm:inline-flex",
                n.id === active ? "bg-surface-2 text-fg" : "text-muted hover:bg-surface-2 hover:text-fg",
              )}
            >
              <n.icon aria-hidden className={cn("h-4 w-4", n.id === active && "text-accent")} />
              {n.label}
            </Link>
          ))}
          <ThemeToggle />
          <LinkButton href="/create" size="sm" variant="secondary" trailingIcon={ArrowRight}>
            Open studio
          </LinkButton>
        </nav>
      </div>
    </header>
  );
}
