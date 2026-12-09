"use client";
import { Clapperboard } from "lucide-react";
import { useEffect, useState } from "react";
import { EmptyState } from "@/components/ds/empty-state/empty-state";
import { LinkButton } from "@/components/ds/link-button/link-button";
import { MediaGrid } from "@/components/ds/media-grid/media-grid";
import { LoadMore } from "@/components/ds/pagination/pagination";
import { PageHeader } from "@/components/ds/page-header/page-header";
import { SegmentedControl } from "@/components/ds/segmented-control/segmented-control";
import { Skeleton } from "@/components/ds/skeleton/skeleton";
import { VideoLoadError } from "@/components/video/video-detail";
import { VideoTile } from "@/components/video/video-tile";
import { useApi } from "@/hooks/use-api";
import { api, ApiProblem } from "@/lib/api";
import { VIDEO_FILTERS, type VideoFilter } from "@/lib/ui-config/video-options";
import { isActiveVideo, type Video, type VideoList } from "@/lib/video-types";

const PAGE = 24;
const listUrl = (filter: VideoFilter, after: string | null) =>
  `/api/v1/videos?limit=${PAGE}${filter !== "all" ? `&status=${filter}` : ""}${after ? `&cursor=${encodeURIComponent(after)}` : ""}`;
const problemText = (e: unknown) => (e instanceof ApiProblem ? `${e.problem.detail ?? e.problem.title} (${e.code})` : String(e));

/** Every video of the user: poster tiles, a status filter, Load more. Refreshes while any tile is active. */
export default function VideosPage() {
  const [filter, setFilter] = useState<VideoFilter>("all");
  const { data: first, error, reload } = useApi<VideoList>(listUrl(filter, null));
  // Pages after the first one (Load more), reset when the filter changes (adjusted during render, no effect).
  const [more, setMore] = useState<{ filter: VideoFilter; items: Video[]; cursor: string | null } | null>(null);
  const extra = more?.filter === filter ? more : null;
  const [loadingMore, setLoadingMore] = useState(false);
  const [moreError, setMoreError] = useState<string | null>(null);

  const items = first ? [...first.data, ...(extra?.items ?? []).filter((v) => !first.data.some((f) => f.id === v.id))] : null;
  const cursor = extra ? extra.cursor : (first?.nextCursor ?? null);

  // While something is queued or running, refresh the first page every 4 s (paused while the tab is hidden).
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
      const page = await api<VideoList>(listUrl(filter, cursor));
      setMore({ filter, items: [...(extra?.items ?? []), ...page.data], cursor: page.nextCursor });
      setMoreError(null);
    } catch (e) {
      setMoreError(problemText(e));
    } finally {
      setLoadingMore(false);
    }
  }

  const shownError = error ? problemText(error) : moreError;
  return (
    <div>
      <PageHeader title="Videos" subtitle="Short clips made from your images and photos." />
      <SegmentedControl
        mode="pressed"
        label="Filter videos by status"
        options={[...VIDEO_FILTERS]}
        value={filter}
        onValueChange={setFilter}
        className="mb-6"
        testId="video-filter"
      />
      {shownError && <VideoLoadError message={shownError} onRetry={() => void reload()} />}
      {!error && items === null && (
        <MediaGrid columns={4}>
          {Array.from({ length: 8 }, (_, i) => (
            <li key={i}>
              <Skeleton className="aspect-square rounded-2xl" />
            </li>
          ))}
        </MediaGrid>
      )}
      {items && items.length === 0 && (
        <EmptyState
          icon={Clapperboard}
          title={filter === "all" ? "No videos yet" : "No videos with this status"}
          body="Open one of your images or an accepted photo and choose Animate."
          action={
            <LinkButton href="/gallery" variant="secondary">
              Go to the gallery
            </LinkButton>
          }
          testId="videos-empty"
        />
      )}
      {items && items.length > 0 && (
        <>
          <MediaGrid columns={4} testId="video-grid">
            {items.map((v) => (
              <VideoTile key={v.id} video={v} />
            ))}
          </MediaGrid>
          <LoadMore className="mt-8" shown={items.length} hasMore={!!cursor} loading={loadingMore} onLoadMore={() => void loadMore()} noun="videos" testId="videos-load-more" />
        </>
      )}
    </div>
  );
}
