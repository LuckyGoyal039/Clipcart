"use client";
import { useState } from "react";
import type { EndFrameCandidates, EndFrameChoice, EndPickerTab } from "@/components/video/end-frame-picker";
import { useApi } from "@/hooks/use-api";
import { useApiPages } from "@/hooks/use-api-pages";
import type { Generation, Photo } from "@/lib/api-types";

const PAGE = 24;

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * The end frame picker's lists for one character (V3), through React Query, fetched lazily: nothing loads until the
 * picker first opens on that tab. Photos: the character's accepted photos (one call, the same cache entry as the
 * character's photo list). Generated: its succeeded generations, 24 per page with a cursor, flattened to their images.
 * Switching character never shows the previous character's pictures.
 */
export function useEndFrameCandidates(characterId: string | null): EndFrameCandidates {
  const [tab, setTab] = useState<EndPickerTab>("photos");
  const [opened, setOpened] = useState<Record<EndPickerTab, boolean>>({ photos: false, generated: false });

  const photos = useApi<{ data: Photo[] }>(characterId && opened.photos ? `/api/v1/characters/${characterId}/photos` : null, {
    keepPrevious: false,
  });
  const generated = useApiPages<Generation>(
    characterId ? `/api/v1/generations?characterId=${encodeURIComponent(characterId)}&status=succeeded&limit=${PAGE}` : null,
    { enabled: opened.generated, keepPrevious: false },
  );

  const open = (t: EndPickerTab) => setOpened((o) => (o[t] ? o : { ...o, [t]: true }));

  const photoItems: EndFrameChoice[] = (photos.data?.data ?? [])
    .filter((p) => p.status === "accepted")
    .map((p, i) => ({ kind: "character_photo", photoId: p.id, thumbnailUrl: p.thumbnailUrl, label: `Photo ${i + 1}` }));
  const generatedItems: EndFrameChoice[] = (generated.items ?? []).flatMap((g) =>
    g.images.map((im) => ({
      kind: "generation_image" as const,
      imageId: im.id,
      thumbnailUrl: im.thumbnailUrl,
      label: `Image ${im.position + 1} of “${[...g.prompt].slice(0, 60).join("")}”`,
    })),
  );

  const isPhotos = tab === "photos";
  const loaded = isPhotos ? photos.data !== undefined : generated.items !== null;
  const error = isPhotos ? photos.error : generated.error;
  return {
    tab,
    onTabChange: (t) => {
      setTab(t);
      open(t);
    },
    items: isPhotos ? photoItems : generatedItems,
    // Not loaded yet counts as loading, so the dialog never flashes "nothing here" before the first answer.
    loading: (isPhotos ? photos.loading : generated.loading) || (!loaded && !error),
    error: error ? message(error) : null,
    onRetry: () => void (isPhotos ? photos.reload() : generated.reload()),
    hasMore: !isPhotos && generated.hasMore,
    loadingMore: !isPhotos && generated.loadingMore,
    onLoadMore: () => void generated.loadMore(),
    onOpen: () => open(tab),
  };
}
