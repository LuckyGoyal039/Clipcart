"use client";
import { Clapperboard } from "lucide-react";
import { useEffect, useState } from "react";
import { EmptyState } from "@/components/ds/empty-state/empty-state";
import { LinkButton } from "@/components/ds/link-button/link-button";
import { MediaGrid } from "@/components/ds/media-grid/media-grid";
import { LoadMore } from "@/components/ds/pagination/pagination";
import { SegmentedControl } from "@/components/ds/segmented-control/segmented-control";
import { Skeleton } from "@/components/ds/skeleton/skeleton";
import { LoadError } from "@/components/load-error";
import { useApi } from "@/hooks/use-api";
import { api, toastError } from "@/lib/api";
import { VIDEO_FILTERS, type VideoFilter } from "@/lib/ui-config/video-options";
import { isActiveVideo, type Video, type VideoList as VideoPage } from "@/lib/video-types";
import { VideoTile } from "./video-tile";

const PAGE = 24;
const listUrl = (filter: VideoFilter, after: string | null) =>
  `/api/v1/videos?limit=${PAGE}${filter !== "all" ? `&status=${filter}` : ""}${after ? `&cursor=${encodeURIComponent(after)}` : ""}`;

/**
 * Every video of the user: a pressed status filter, poster tiles, Load more. Refreshes the first page every 4 s while
 * any tile is queued or running. Used by /videos and by the gallery's Videos view.
 */
export function VideoList() {
  const [filter, setFilter] = useState<VideoFilter>("all");
  const { data: first, error, loading, reload } = useApi<VideoPage>(listUrl(filter, null));
  // Pages after the first one (Load more), reset when the filter changes (adjusted during render, no effect).
  const [more, setMore] = useState<{ filter: VideoFilter; items: Video[]; cursor: string | null } | null>(null);
  const extra = more?.filter === filter ? more : null;
  const [loadingMore, setLoadingMore] = useState(false);

  const items = first ? [...first.data, ...(extra?.items ?? []).filter((v) => !first.data.some((f) => f.id === v.id))] : null;
  const cursor = extra ? extra.cursor : (first?.nextCursor ?? null);

  const anyActive = !!items?.some(isActiveVideo);
  useEffect(() => {
    if (!anyActive) return;
    const t = setInterval(() => {
      if (!document.hidden) void reload();
    }, 4000);
    return () => clearInterval(t);
  }, [anyActive, reload]);

  async function loadMore() {
    if (!cursor) return;
    setLoadingMore(true);
    try {
      const page = await api<VideoPage>(listUrl(filter, cursor));
      setMore({ filter, items: [...(extra?.items ?? []), ...page.data], cursor: page.nextCursor });
    } catch (e) {
      toastError(e);
    } finally {
      setLoadingMore(false);
    }
  }

  return (
    <div>
      <SegmentedControl
        mode="pressed"
        variant="track"
        label="Filter videos by status"
        options={[...VIDEO_FILTERS]}
        value={filter}
        onValueChange={setFilter}
        className="mb-6 max-w-full overflow-x-auto"
        testId="video-filter"
      />
      {error ? (
        <LoadError error={error} onRetry={reload} />
      ) : loading && !first ? (
        <MediaGrid columns={4} aria-busy>
          {Array.from({ length: 8 }, (_, i) => (
            <li key={i}>
              <Skeleton shape="image" />
            </li>
          ))}
        </MediaGrid>
      ) : items && items.length === 0 ? (
        <EmptyState
          icon={Clapperboard}
          title={filter === "all" ? "No videos yet" : "Nothing here"}
          body={filter === "all" ? "Open one of your images or an accepted photo and choose Animate." : "No videos with this status right now."}
          action={<LinkButton href="/gallery">Go to the gallery</LinkButton>}
          testId="videos-empty"
        />
      ) : items ? (
        <>
          <MediaGrid columns={4} testId="video-grid">
            {items.map((v, i) => (
              <VideoTile key={v.id} video={v} className="animate-fade-up" style={{ animationDelay: `${Math.min(i, 12) * 30}ms` }} />
            ))}
          </MediaGrid>
          <LoadMore
            className="mt-8"
            shown={items.length}
            hasMore={!!cursor}
            loading={loadingMore}
            onLoadMore={() => void loadMore()}
            noun={items.length === 1 ? "video" : "videos"}
            testId="videos-load-more"
          />
        </>
      ) : null}
    </div>
  );
}
