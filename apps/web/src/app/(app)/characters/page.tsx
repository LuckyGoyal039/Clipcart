"use client";
import { ImageOff, Plus, Users } from "lucide-react";
import Link from "next/link";
import { LinkButton } from "@/components/ui/button";
import { EmptyState, PageHeader, Skeleton } from "@/components/ui/misc";
import { ErrorPanel } from "@/components/error-panel";
import { useApi } from "@/hooks/use-api";
import { cn } from "@/lib/cn";
import type { Character, Page } from "@/lib/api-types";

export default function CharactersPage() {
  const { data, error, loading, reload } = useApi<Page<Character>>("/api/v1/characters?limit=50");
  const list = data?.data ?? [];

  return (
    <div>
      <PageHeader
        title="Characters"
        subtitle="Each character is one person, with their consent and reference photos."
        actions={
          <LinkButton href="/characters/new">
            <Plus className="h-4 w-4" /> New character
          </LinkButton>
        }
      />
      {error ? (
        <ErrorPanel error={error} onRetry={reload} />
      ) : loading && !data ? (
        <div className="grid grid-cols-2 gap-4 md:grid-cols-3 xl:grid-cols-4">
          {Array.from({ length: 4 }).map((_, i) => (
            <Skeleton key={i} className="aspect-[4/5] rounded-2xl" />
          ))}
        </div>
      ) : list.length === 0 ? (
        <EmptyState
          icon={<Users className="h-6 w-6" />}
          title="No characters yet"
          body="Create a character from a few clear photos of one person. Then generate them anywhere."
          action={
            <LinkButton href="/characters/new">
              <Plus className="h-4 w-4" /> Create your first character
            </LinkButton>
          }
        />
      ) : (
        <ul className="grid grid-cols-2 gap-4 md:grid-cols-3 xl:grid-cols-4" data-testid="character-list">
          {list.map((c, i) => (
            <li key={c.id} className="animate-fade-up" style={{ animationDelay: `${i * 40}ms` }}>
              <Link
                href={`/characters/${c.id}`}
                data-testid="character-card"
                className="group relative block aspect-[4/5] overflow-hidden rounded-2xl border border-line bg-surface transition hover:border-line-strong"
              >
                {c.coverPhotoUrl ? (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img src={c.coverPhotoUrl} alt={c.name} className="h-full w-full object-cover transition duration-500 group-hover:scale-[1.04]" />
                ) : (
                  <div className="grid h-full w-full place-items-center text-subtle">
                    <ImageOff className="h-6 w-6" />
                  </div>
                )}
                <div
                  className={cn(
                    "absolute inset-x-0 bottom-0 p-4 pt-14",
                    // Over a photo the caption is always light on a dark fade; without one it uses the page colours.
                    c.coverPhotoUrl
                      ? "dark bg-gradient-to-t from-black/90 via-black/40 to-transparent"
                      : "dark:bg-gradient-to-t dark:from-black/90 dark:via-black/40 dark:to-transparent",
                  )}
                >
                  <p className="truncate text-base font-semibold">{c.name}</p>
                  <p className="mt-0.5 text-xs text-muted">
                    {c.photos.total} photo{c.photos.total === 1 ? "" : "s"}
                    {c.readiness.canUseInstantId ? " · ready to generate" : c.readiness.state === "analyzing" ? " · checking photos" : " · needs a clear photo"}
                  </p>
                </div>
              </Link>
            </li>
          ))}
          <li>
            <Link
              href="/characters/new"
              className="flex aspect-[4/5] flex-col items-center justify-center gap-3 rounded-2xl border border-dashed border-line-strong text-muted transition hover:border-accent/60 hover:text-fg"
            >
              <Plus className="h-6 w-6" />
              <span className="text-sm">New character</span>
            </Link>
          </li>
        </ul>
      )}
    </div>
  );
}
