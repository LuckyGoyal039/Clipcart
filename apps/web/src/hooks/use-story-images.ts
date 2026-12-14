"use client";
import { useState } from "react";
import type { StoryImageCandidates, StoryImageChoice } from "@/components/video/story-image-picker";
import { useApiPages } from "@/hooks/use-api-pages";
import type { Generation } from "@/lib/api-types";

const PAGE = 24;
const PATH = `/api/v1/generations?status=succeeded&limit=${PAGE}`;

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** A generation's images as picker choices. */
export function toStoryChoices(gens: readonly Generation[]): StoryImageChoice[] {
  return gens.flatMap((g) =>
    g.images.map((im) => ({
      imageId: im.id,
      generationId: g.id,
      thumbnailUrl: im.thumbnailUrl,
      label: `Image ${im.position + 1} of “${[...g.prompt].slice(0, 60).join("")}”`,
    })),
  );
}

/**
 * The story picker's list: the user's succeeded generations made with a character (any character), 24 per page
 * with a cursor (React Query useApiPages), flattened to their images. Fetched lazily: nothing loads until the picker
 * first opens. Images made without a character are left out (the API refuses them: a video belongs to a character).
 */
export function useStoryImages(): StoryImageCandidates {
  const [opened, setOpened] = useState(false);
  const list = useApiPages<Generation>(PATH, { enabled: opened });
  const items = toStoryChoices((list.items ?? []).filter((g) => g.characterId));

  return {
    items,
    // Not loaded yet counts as loading, so the dialog never flashes "nothing here" before the first answer.
    loading: list.loading || (!list.items && !list.error),
    error: list.error ? message(list.error) : null,
    onRetry: () => void list.reload(),
    hasMore: list.hasMore,
    loadingMore: list.loadingMore,
    onLoadMore: () => void list.loadMore(),
    onOpen: () => setOpened(true),
  };
}
