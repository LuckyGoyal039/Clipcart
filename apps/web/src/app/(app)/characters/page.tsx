"use client";
import { Plus, Users } from "lucide-react";
import Link from "next/link";
import { cn } from "@/components/ds/_internal/cn";
import { initials } from "@/components/ds/avatar/avatar";
import { EmptyState } from "@/components/ds/empty-state/empty-state";
import { ImageFrame } from "@/components/ds/image-frame/image-frame";
import { LinkButton } from "@/components/ds/link-button/link-button";
import { PageHeader } from "@/components/ds/page-header/page-header";
import { Skeleton } from "@/components/ds/skeleton/skeleton";
import { LoadError } from "@/components/load-error";
import { useApi } from "@/hooks/use-api";
import type { Character, Page } from "@/lib/api-types";

const GRID = "grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-4 2xl:grid-cols-5";

/** One line under the name. The exact words are e2e contracts ("3 photos · ready to generate"). */
function readinessText(c: Character) {
  return c.readiness.canUseInstantId ? "ready to generate" : c.readiness.state === "analyzing" ? "checking photos" : "needs a clear photo";
}

export default function CharactersPage() {
  const { data, error, loading, reload } = useApi<Page<Character>>("/api/v1/characters?limit=50");
  const list = data?.data ?? [];

  return (
    <div>
      <PageHeader
        title="Characters"
        subtitle="Each character is one person, with their consent and reference photos."
        actions={
          <LinkButton href="/characters/new" leadingIcon={Plus}>
            New character
          </LinkButton>
        }
      />
      {error ? (
        <LoadError error={error} onRetry={reload} />
      ) : loading && !data ? (
        <div className={GRID} aria-busy>
          {Array.from({ length: 4 }).map((_, i) => (
            <Skeleton key={i} className="aspect-[3/4] w-full rounded-card" />
          ))}
        </div>
      ) : list.length === 0 ? (
        <EmptyState
          icon={Users}
          title="No characters yet"
          body="Create a character from a few clear photos of one person. Then generate them anywhere."
          action={
            <LinkButton href="/characters/new" leadingIcon={Plus}>
              Create your first character
            </LinkButton>
          }
        />
      ) : (
        <ul className={GRID} data-testid="character-list">
          {list.map((c, i) => {
            const ready = c.readiness.canUseInstantId;
            const checking = !ready && c.readiness.state === "analyzing";
            return (
              <li key={c.id} className="animate-fade-up" style={{ animationDelay: `${i * 40}ms` }}>
                <Link href={`/characters/${c.id}`} data-testid="character-card" className="group block rounded-card focus-ring">
                  {c.coverPhotoUrl ? (
                    <ImageFrame
                      src={c.coverPhotoUrl}
                      alt={c.name}
                      aspect="portrait"
                      className="ring-1 ring-line transition-[box-shadow,transform] duration-base ease-standard group-hover:-translate-y-0.5 group-hover:shadow-raised group-hover:ring-line-control"
                      slotProps={{ img: { className: "transition-transform duration-slow ease-standard group-hover:scale-105" } }}
                    />
                  ) : (
                    <div className="grid aspect-[3/4] place-items-center rounded-2xl bg-surface-2 ring-1 ring-line transition-shadow duration-base group-hover:ring-line-control">
                      <span aria-hidden className="grid h-16 w-16 place-items-center rounded-pill bg-accent-subtle text-h3 text-accent-subtle-fg">
                        {initials(c.name)}
                      </span>
                    </div>
                  )}
                  <div className="mt-2.5 min-w-0 px-0.5">
                    <p className="truncate text-base font-semibold text-fg">{c.name}</p>
                    <p className="flex items-center gap-1.5 text-caption text-muted">
                      <span aria-hidden className={cn("h-1.5 w-1.5 shrink-0 rounded-pill", ready ? "bg-ok" : checking ? "bg-info" : "bg-warn")} />
                      <span className="truncate">
                        {c.photos.total} photo{c.photos.total === 1 ? "" : "s"} · {readinessText(c)}
                      </span>
                    </p>
                  </div>
                </Link>
              </li>
            );
          })}
          <li>
            <Link
              href="/characters/new"
              className="flex aspect-[3/4] flex-col items-center justify-center gap-3 rounded-2xl border-2 border-dashed border-line-control text-muted transition-colors duration-fast hover:border-accent hover:bg-accent-subtle hover:text-accent-subtle-fg focus-ring"
            >
              <span className="grid h-12 w-12 place-items-center rounded-pill bg-surface-2">
                <Plus aria-hidden className="h-5 w-5" />
              </span>
              <span className="text-sm font-medium">New character</span>
            </Link>
          </li>
        </ul>
      )}
    </div>
  );
}
