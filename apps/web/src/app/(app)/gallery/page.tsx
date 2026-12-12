"use client";
import { Images, Sparkles } from "lucide-react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useState } from "react";
import { Badge } from "@/components/ds/badge/badge";
import { EmptyState } from "@/components/ds/empty-state/empty-state";
import { ImageFrame } from "@/components/ds/image-frame/image-frame";
import { LinkButton } from "@/components/ds/link-button/link-button";
import { LoadMore } from "@/components/ds/pagination/pagination";
import { PageHeader } from "@/components/ds/page-header/page-header";
import { SegmentedControl } from "@/components/ds/segmented-control/segmented-control";
import { Skeleton } from "@/components/ds/skeleton/skeleton";
import { GenerationStatusBadge, bestScore } from "@/components/generation-card";
import { LoadError } from "@/components/load-error";
import { VideoList } from "@/components/video/video-list";
import { ImageScoreBadge } from "@/components/score";
import { useApi } from "@/hooks/use-api";
import { isActive } from "@/hooks/use-generation";
import { api, toastError } from "@/lib/api";
import type { Generation, GenerationStatus, Page } from "@/lib/api-types";

type Filter = GenerationStatus | "all";
type Kind = "images" | "videos";

const KINDS: { value: Kind; label: string; testId: string }[] = [
  { value: "images", label: "Images", testId: "gallery-kind-images" },
  { value: "videos", label: "Videos", testId: "gallery-kind-videos" },
];

/** Labels are e2e contracts: the filters are pressed buttons named exactly "Done", "Running", … */
const FILTERS: { value: Filter; label: string }[] = [
  { value: "all", label: "All" },
  { value: "succeeded", label: "Done" },
  { value: "running", label: "Running" },
  { value: "queued", label: "Queued" },
  { value: "failed", label: "Failed" },
];

const GRID = "grid grid-cols-2 gap-3 sm:grid-cols-3 md:gap-4 lg:grid-cols-4 2xl:grid-cols-5";

export default function GalleryPage() {
  const [filter, setFilter] = useState<Filter>("all");
  // Images | Videos lives in the URL (?tab=videos), so Back from a video lands on the Videos view again.
  const router = useRouter();
  const pathname = usePathname();
  const kind: Kind = useSearchParams().get("tab") === "videos" ? "videos" : "images";
  const setKind = (k: Kind) => router.replace(k === "videos" ? `${pathname}?tab=videos` : pathname, { scroll: false });
  const path = `/api/v1/generations?limit=24${filter === "all" ? "" : `&status=${filter}`}`;
  const { data, error, loading, reload, setData } = useApi<Page<Generation>>(kind === "images" ? path : null);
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
      <PageHeader
        title="Gallery"
        subtitle={kind === "images" ? "Every image you generated, with its face-match score." : "Short clips made from your images and photos."}
        actions={
          <LinkButton href="/create" leadingIcon={Sparkles}>
            Create
          </LinkButton>
        }
      />
      <SegmentedControl label="Show" variant="track" options={KINDS} value={kind} onValueChange={setKind} className="mb-4" testId="gallery-kind" />
      {kind === "videos" ? (
        <VideoList />
      ) : (
        <>
          <SegmentedControl
            mode="pressed"
            label="Filter by status"
            variant="track"
            options={FILTERS}
            value={filter}
            onValueChange={setFilter}
            className="mb-6 max-w-full overflow-x-auto"
          />
          {error ? (
            <LoadError error={error} onRetry={reload} />
          ) : loading && !data ? (
            <div className={GRID} aria-busy>
              {Array.from({ length: 10 }).map((_, i) => (
                <Skeleton key={i} shape="image" />
              ))}
            </div>
          ) : items.length === 0 ? (
            <EmptyState
              icon={Images}
              title={filter === "all" ? "Your gallery is empty" : "Nothing here"}
              body={filter === "all" ? "Generated images land here with their face-match score." : "No generations with this status right now."}
              action={<LinkButton href="/create">Generate an image</LinkButton>}
            />
          ) : (
            <>
              <ul className={GRID} data-testid="gallery-grid">
                {items.map((g, i) => (
                  <li key={g.id} className="animate-fade-up" style={{ animationDelay: `${Math.min(i, 12) * 30}ms` }}>
                    <GalleryTile g={g} />
                  </li>
                ))}
              </ul>
              <LoadMore className="mt-8" shown={items.length} hasMore={!!data?.nextCursor} loading={more} onLoadMore={loadMore} noun={items.length === 1 ? "generation" : "generations"} />
            </>
          )}
        </>
      )}
    </div>
  );
}

const glass = "border-line-strong bg-bg/70 text-fg backdrop-blur-md";

function GalleryTile({ g }: { g: Generation }) {
  const img = g.images[0];
  // The badge shows the best match of the set; the tile still shows the first image.
  const best = bestScore(g);
  const badgeImg = g.images.find((i) => i.scores.arcface === best && best != null) ?? img;
  // No character (plain text-to-image): nothing to compare a face with, so no score badge.
  return (
    <Link
      href={`/generations/${g.id}`}
      className="group block rounded-card focus-ring"
      data-testid="gallery-item"
      data-status={g.status}
    >
      <ImageFrame
        src={img?.thumbnailUrl}
        alt={g.prompt}
        state={img ? "ready" : isActive(g) ? "loading" : g.status === "failed" ? "error" : "empty"}
        errorLabel="Generation failed"
        className="ring-1 ring-line transition-[box-shadow,transform] duration-base ease-standard group-hover:-translate-y-0.5 group-hover:shadow-raised group-hover:ring-line-control"
        slotProps={{ img: { className: "transition-transform duration-slow ease-standard group-hover:scale-105" } }}
        imgProps={{ loading: "lazy" }}
        topLeft={badgeImg ? (g.characterId ? <ImageScoreBadge image={badgeImg} size="sm" /> : undefined) : <GenerationStatusBadge gen={g} />}
        bottomLeft={img && isActive(g) ? <GenerationStatusBadge gen={g} /> : undefined}
        bottomRight={
          g.images.length > 1 || g.faceMethod === "prompt_only" ? (
            <span className="flex gap-1">
              {g.faceMethod === "prompt_only" && (
                <Badge className={glass} testId="method-chip" title="Prompt only: no face lock">
                  Prompt only
                </Badge>
              )}
              {g.images.length > 1 && (
                <Badge className={`${glass} font-mono tabular-nums`} testId="image-count" title={`${g.images.length} images`}>
                  ×{g.images.length}
                </Badge>
              )}
            </span>
          ) : undefined
        }
      />
      <div className="mt-2 min-w-0 px-0.5">
        <p className="truncate text-sm text-fg">{g.prompt}</p>
        <p className="truncate text-caption text-muted">
          {g.characterName ?? (g.characterId ? "Character" : "No character")} · {new Date(g.createdAt).toLocaleDateString(undefined, { month: "short", day: "numeric" })}
        </p>
      </div>
    </Link>
  );
}
