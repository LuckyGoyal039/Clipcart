"use client";
import { Images, Sparkles } from "lucide-react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useState } from "react";
import { EmptyState } from "@/components/ds/empty-state/empty-state";
import { LinkButton } from "@/components/ds/link-button/link-button";
import { LoadMore } from "@/components/ds/pagination/pagination";
import { PageHeader } from "@/components/ds/page-header/page-header";
import { SegmentedControl } from "@/components/ds/segmented-control/segmented-control";
import { Skeleton } from "@/components/ds/skeleton/skeleton";
import { GalleryTile } from "@/components/gallery-tile";
import { LoadError } from "@/components/load-error";
import { VideoList } from "@/components/video/video-list";
import { useApi } from "@/hooks/use-api";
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
  const params = useSearchParams();
  const kind: Kind = params.get("tab") === "videos" ? "videos" : "images";
  const setKind = (k: Kind) => router.replace(k === "videos" ? `${pathname}?tab=videos` : pathname, { scroll: false });
  // ?pack=<id> (Create's "See the pack in Gallery"): only that photoshoot pack's images.
  const pack = /^[0-9a-f-]{36}$/i.test(params.get("pack") ?? "") ? params.get("pack") : null;
  const path = `/api/v1/generations?limit=24${filter === "all" ? "" : `&status=${filter}`}${pack ? `&packId=${pack}` : ""}`;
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
          {pack && (
            <p className="mb-4 flex flex-wrap items-center gap-2 text-sm text-muted" data-testid="gallery-pack-filter">
              Showing one photoshoot pack{items[0]?.pack ? `: ${items[0].pack.name}` : ""}.
              <Link href={pathname} className="text-accent underline-offset-4 hover:underline focus-ring">
                Show everything
              </Link>
            </p>
          )}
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
