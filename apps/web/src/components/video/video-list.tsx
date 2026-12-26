"use client";
import { Clapperboard } from "lucide-react";
import { useState } from "react";
import { EmptyState } from "@/components/ds/empty-state/empty-state";
import { LinkButton } from "@/components/ds/link-button/link-button";
import { MediaGrid } from "@/components/ds/media-grid/media-grid";
import { LoadMore } from "@/components/ds/pagination/pagination";
import { SegmentedControl } from "@/components/ds/segmented-control/segmented-control";
import { Skeleton } from "@/components/ds/skeleton/skeleton";
import { LoadError } from "@/components/load-error";
import { useApiPages } from "@/hooks/use-api-pages";
import { VIDEO_FILTERS, type VideoFilter } from "@/lib/ui-config/video-options";
import { isActiveVideo, type Video } from "@/lib/video-types";
import { VideoTile } from "./video-tile";

const PAGE = 24;
const listUrl = (filter: VideoFilter) => `/api/v1/videos?limit=${PAGE}${filter !== "all" ? `&status=${filter}` : ""}`;
const REFRESH_MS = 4000;

/**
 * Every video of the user: a pressed status filter, poster tiles, Load more. Refreshes the list every 4 s while
 * any tile is queued or running (React Query, paused while the tab is hidden). Used by /videos and by the gallery's
 * Videos view.
 */
export function VideoList() {
  const [filter, setFilter] = useState<VideoFilter>("all");
  const { items, error, loading, reload, loadMore, hasMore, loadingMore } = useApiPages<Video>(listUrl(filter), {
    refetchInterval: (list) => (list.some(isActiveVideo) ? REFRESH_MS : false),
  });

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
      ) : loading && !items ? (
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
          body={
            filter === "all"
              ? "Paste a story and get a whole video, or open one of your images and choose Animate."
              : "No videos with this status right now."
          }
          action={filter === "all" ? <LinkButton href="/videos/new">New video</LinkButton> : <LinkButton href="/gallery">Go to the gallery</LinkButton>}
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
            hasMore={hasMore}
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
