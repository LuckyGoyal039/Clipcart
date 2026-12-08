"use client";
import { AlertTriangle, Images, Loader2, Sparkles } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { ErrorPanel } from "@/components/error-panel";
import { GenerationStatusBadge, bestScore } from "@/components/generation-card";
import { ImageScoreBadge } from "@/components/score";
import { Button, LinkButton } from "@/components/ui/button";
import { Badge, EmptyState, PageHeader, Skeleton } from "@/components/ui/misc";
import { useApi } from "@/hooks/use-api";
import { api, toastError } from "@/lib/api";
import type { Generation, GenerationStatus, Page } from "@/lib/api-types";
import { cn } from "@/lib/cn";

const FILTERS: { id: GenerationStatus | "all"; label: string }[] = [
  { id: "all", label: "All" },
  { id: "succeeded", label: "Done" },
  { id: "running", label: "Running" },
  { id: "queued", label: "Queued" },
  { id: "failed", label: "Failed" },
];

export default function GalleryPage() {
  const [filter, setFilter] = useState<GenerationStatus | "all">("all");
  const path = `/api/v1/generations?limit=24${filter === "all" ? "" : `&status=${filter}`}`;
  const { data, error, loading, reload, setData } = useApi<Page<Generation>>(path);
  const [more, setMore] = useState(false);
  const items = data?.data ?? [];

  async function loadMore() {
    if (!data?.nextCursor) return;
    setMore(true);
    try {
      const next = await api<Page<Generation>>(`${path}&cursor=${encodeURIComponent(data.nextCursor)}`);
      setData({ data: [...data.data, ...next.data], nextCursor: next.nextCursor });
    } catch (e) {
      toastError(e);
    } finally {
      setMore(false);
    }
  }

  return (
    <div>
      <PageHeader title="Gallery" subtitle="Every image you generated, with its face-match score." actions={<LinkButton href="/create"><Sparkles className="h-4 w-4" /> Create</LinkButton>} />
      <div className="mb-6 flex flex-wrap gap-1.5">
        {FILTERS.map((f) => (
          <button
            key={f.id}
            onClick={() => setFilter(f.id)}
            className={cn("rounded-full border px-3 py-1 text-xs transition", filter === f.id ? "border-accent/50 bg-accent/10 text-fg" : "border-line text-muted hover:text-fg")}
          >
            {f.label}
          </button>
        ))}
      </div>
      {error ? (
        <ErrorPanel error={error} onRetry={reload} />
      ) : loading && !data ? (
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4 2xl:grid-cols-5">
          {Array.from({ length: 10 }).map((_, i) => (
            <Skeleton key={i} className="aspect-square rounded-2xl" />
          ))}
        </div>
      ) : items.length === 0 ? (
        <EmptyState icon={<Images className="h-6 w-6" />} title={filter === "all" ? "Your gallery is empty" : "Nothing here"} body="Generated images land here with their face-match score." action={<LinkButton href="/create">Generate an image</LinkButton>} />
      ) : (
        <>
          <ul className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4 2xl:grid-cols-5" data-testid="gallery-grid">
            {items.map((g, i) => (
              <li key={g.id} className="animate-fade-up" style={{ animationDelay: `${Math.min(i, 12) * 30}ms` }}>
                <GalleryTile g={g} />
              </li>
            ))}
          </ul>
          {data?.nextCursor && (
            <div className="mt-8 flex justify-center">
              <Button variant="secondary" onClick={loadMore} loading={more}>
                Load more
              </Button>
            </div>
          )}
        </>
      )}
    </div>
  );
}

function GalleryTile({ g }: { g: Generation }) {
  const img = g.images[0];
  // The badge shows the best match of the set; the tile still shows the first image.
  const best = bestScore(g);
  const badgeImg = g.images.find((i) => i.scores.arcface === best && best != null) ?? img;
  return (
    <Link
      href={`/generations/${g.id}`}
      className="group relative block aspect-square overflow-hidden rounded-2xl border border-line bg-surface transition hover:border-line-strong"
      data-testid="gallery-item"
      data-status={g.status}
    >
      {img ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={img.thumbnailUrl} alt={g.prompt} loading="lazy" className="h-full w-full object-cover transition duration-500 group-hover:scale-[1.05]" />
      ) : g.status === "queued" || g.status === "running" ? (
        <div className="shimmer grid h-full w-full place-items-center">
          <Loader2 className="h-5 w-5 animate-spin text-accent/80" />
        </div>
      ) : (
        <div className="grid h-full w-full place-items-center text-subtle">{g.status === "failed" ? <AlertTriangle className="h-5 w-5 text-bad/70" /> : null}</div>
      )}
      <div className="absolute left-2 top-2 flex gap-1">
        {badgeImg ? <ImageScoreBadge image={badgeImg} size="sm" /> : <GenerationStatusBadge gen={g} />}
      </div>
      {(g.images.length > 1 || g.faceMethod === "prompt_only") && (
        <div className="absolute right-2 top-2 flex gap-1">
          {g.faceMethod === "prompt_only" && (
            <Badge className="dark bg-black/55" data-testid="method-chip" title="Prompt only: no face lock">
              Prompt only
            </Badge>
          )}
          {g.images.length > 1 && (
            <Badge className="dark bg-black/55 font-mono tabular-nums" data-testid="image-count" title={`${g.images.length} images`}>
              ×{g.images.length}
            </Badge>
          )}
        </div>
      )}
      <div className="dark absolute inset-x-0 bottom-0 translate-y-1 bg-gradient-to-t from-black/90 to-transparent p-3 pt-10 opacity-0 transition group-hover:translate-y-0 group-hover:opacity-100">
        <p className="line-clamp-2 text-xs leading-snug">{g.prompt}</p>
        {g.characterName && <p className="mt-1 text-[11px] text-muted">{g.characterName}</p>}
      </div>
    </Link>
  );
}
