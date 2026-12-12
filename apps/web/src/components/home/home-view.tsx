"use client";
import { ArrowRight, Images, Plus } from "lucide-react";
import Link from "next/link";
import type { ReactNode } from "react";
import { cn } from "@/components/ds/_internal/cn";
import { Avatar } from "@/components/ds/avatar/avatar";
import { Badge } from "@/components/ds/badge/badge";
import { Card } from "@/components/ds/card/card";
import { EmptyState } from "@/components/ds/empty-state/empty-state";
import { LinkButton } from "@/components/ds/link-button/link-button";
import { PageHeader } from "@/components/ds/page-header/page-header";
import { Skeleton } from "@/components/ds/skeleton/skeleton";
import { GalleryTile } from "@/components/gallery-tile";
import { useTalkingEnabled } from "@/components/video/video-feature";
import { VideoTile } from "@/components/video/video-tile";
import { useApi } from "@/hooks/use-api";
import type { Character, Generation, Page } from "@/lib/api-types";
import { HOME_ACTIONS, MAKE_LINKS, USE_CASES, type UseCase } from "@/lib/ui-config/home";
import type { Video, VideoList } from "@/lib/video-types";

const RECENT = 8;
const ACTION_COLS: Record<number, string> = { 1: "sm:grid-cols-1", 2: "sm:grid-cols-2", 3: "sm:grid-cols-3" };

function Section({ title, link, children, testId }: { title: string; link?: { href: string; label: string }; children: ReactNode; testId?: string }) {
  return (
    <section className="mt-7" data-testid={testId} aria-labelledby={testId ? `${testId}-title` : undefined}>
      <div className="mb-2.5 flex items-baseline justify-between gap-3">
        <h2 id={testId ? `${testId}-title` : undefined} className="text-sm font-semibold text-fg">
          {title}
        </h2>
        {link && (
          <Link href={link.href} className="rounded text-caption font-medium text-muted underline-offset-4 hover:text-fg hover:underline focus-ring">
            {link.label}
          </Link>
        )}
      </div>
      {children}
    </section>
  );
}

function UseCaseCard({ u }: { u: UseCase }) {
  const Icon = u.icon;
  const body = (
    <>
      <div className="flex items-center justify-between gap-2">
        <Icon aria-hidden className="h-4 w-4 text-muted" />
        {!u.ready && <Badge size="sm">Coming soon</Badge>}
      </div>
      <p className="mt-2 text-sm font-medium text-fg">{u.title}</p>
      <p className="mt-0.5 text-caption text-muted">{u.description}</p>
    </>
  );
  if (u.ready)
    return (
      <Card asChild padding="sm" interactive className="h-full">
        <Link href={u.href} data-testid={u.testId} data-ready="true">
          {body}
        </Link>
      </Card>
    );
  return (
    <Card padding="sm" variant="dashed" aria-disabled="true" data-ready="false" testId={u.testId} className="h-full cursor-not-allowed opacity-75">
      {body}
    </Card>
  );
}

/** /home: three ways to make something, the use cases on the way, your characters and your latest images and videos. */
export function HomeView({ firstName }: { firstName: string }) {
  const talking = useTalkingEnabled();
  const actions = HOME_ACTIONS.filter((a) => a.requires !== "talking" || talking);
  const chars = useApi<Page<Character>>("/api/v1/characters?limit=12");
  const gens = useApi<Page<Generation>>(`/api/v1/generations?limit=${RECENT}`);
  const vids = useApi<VideoList>(`/api/v1/videos?limit=${RECENT}`);

  // Newest first across images and videos. A failed video list (videos switched off) just leaves videos out.
  const recent: ({ kind: "image"; at: string; g: Generation } | { kind: "video"; at: string; v: Video })[] = [
    ...(gens.data?.data ?? []).map((g) => ({ kind: "image" as const, at: g.createdAt, g })),
    ...(vids.data?.data ?? []).map((v) => ({ kind: "video" as const, at: v.createdAt, v })),
  ]
    .sort((a, b) => b.at.localeCompare(a.at))
    .slice(0, RECENT);
  const recentLoading = gens.loading && !gens.data;
  const characters = chars.data?.data ?? [];

  return (
    <div>
      <PageHeader title={`Hi, ${firstName}`} subtitle="Make images and videos that keep your character's face." className="mb-5" />

      <ul className={cn("grid gap-3", ACTION_COLS[actions.length] ?? "sm:grid-cols-3")} data-testid="home-actions">
        {actions.map((a) => {
          const Icon = a.icon;
          return (
            <li key={a.id}>
              <Card asChild padding="none" interactive className="group flex h-full items-start gap-3 p-4">
                <Link href={MAKE_LINKS[a.id]} data-testid={a.testId}>
                  <span className="grid h-9 w-9 shrink-0 place-items-center rounded-lg bg-accent-subtle text-accent-subtle-fg">
                    <Icon aria-hidden className="h-4 w-4" />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block text-sm font-semibold text-fg">{a.title}</span>
                    <span className="mt-0.5 block text-caption text-muted">{a.description}</span>
                  </span>
                  <ArrowRight aria-hidden className="mt-0.5 h-4 w-4 shrink-0 text-muted transition-transform duration-fast group-hover:translate-x-0.5" />
                </Link>
              </Card>
            </li>
          );
        })}
      </ul>

      <Section title="Use cases" testId="home-use-cases">
        <ul className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          {USE_CASES.map((u) => (
            <li key={u.id}>
              <UseCaseCard u={u} />
            </li>
          ))}
        </ul>
      </Section>

      <Section title="Your characters" link={characters.length ? { href: "/characters", label: "See all" } : undefined} testId="home-characters">
        {chars.loading && !chars.data ? (
          <div className="flex gap-3" aria-busy>
            {Array.from({ length: 5 }).map((_, i) => (
              <Skeleton key={i} className="h-14 w-14 rounded-full" />
            ))}
          </div>
        ) : characters.length === 0 ? (
          <Card variant="dashed" padding="sm" className="flex flex-wrap items-center justify-between gap-3" testId="home-characters-empty">
            <p className="text-caption text-muted">No characters yet. A character is one person, made from a few clear photos.</p>
            <LinkButton href="/characters/new" size="sm" leadingIcon={Plus}>
              Create a character
            </LinkButton>
          </Card>
        ) : (
          <ul className="flex gap-3 overflow-x-auto pb-1" data-testid="home-character-list">
            {characters.map((c) => (
              <li key={c.id} className="w-16 shrink-0">
                <Link href={`/characters/${c.id}`} className="group block rounded-lg text-center focus-ring" data-testid="home-character">
                  <Avatar name={c.name} src={c.coverPhotoUrl} size="lg" decorative className="mx-auto transition-shadow duration-fast group-hover:ring-2 group-hover:ring-line-control" />
                  <span className="mt-1 block truncate text-caption text-fg">{c.name}</span>
                </Link>
              </li>
            ))}
            <li className="w-16 shrink-0">
              <Link href="/characters/new" className="group block rounded-lg text-center focus-ring">
                <span className="mx-auto grid h-14 w-14 place-items-center rounded-full border border-dashed border-line-strong text-muted transition-colors duration-fast group-hover:text-fg">
                  <Plus aria-hidden className="h-5 w-5" />
                </span>
                <span className="mt-1 block truncate text-caption text-muted">New</span>
              </Link>
            </li>
          </ul>
        )}
      </Section>

      <Section title="Recent" link={recent.length ? { href: "/gallery", label: "Open gallery" } : undefined} testId="home-recent">
        {recentLoading ? (
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4" aria-busy>
            {Array.from({ length: 4 }).map((_, i) => (
              <Skeleton key={i} shape="image" />
            ))}
          </div>
        ) : recent.length === 0 ? (
          <EmptyState
            size="sm"
            icon={Images}
            title="Nothing made yet"
            body="Your images and videos show up here."
            action={
              <LinkButton href={MAKE_LINKS.image} size="sm">
                Make an image
              </LinkButton>
            }
            testId="home-recent-empty"
          />
        ) : (
          <ul className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4" data-testid="home-recent-grid">
            {recent.map((r) =>
              r.kind === "image" ? (
                <li key={`g${r.g.id}`}>
                  <GalleryTile g={r.g} />
                </li>
              ) : (
                <VideoTile key={`v${r.v.id}`} video={r.v} />
              ),
            )}
          </ul>
        )}
      </Section>
    </div>
  );
}
