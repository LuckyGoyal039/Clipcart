"use client";
import { useCallback, useRef, useState } from "react";
import type { StoryImageCandidates, StoryImageChoice } from "@/components/video/story-image-picker";
import { api } from "@/lib/api";
import type { Generation } from "@/lib/api-types";

const PAGE = 24;

type State = { items: StoryImageChoice[]; loaded: boolean; loading: boolean; loadingMore: boolean; error: string | null; cursor: string | null };
const EMPTY: State = { items: [], loaded: false, loading: false, loadingMore: false, error: null, cursor: null };

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * The story picker's list: the user's succeeded generations made with a character (any character), 24 per page
 * with a cursor, flattened to their images. Fetched lazily: nothing loads until the picker first opens. Images made
 * without a character are left out (the API refuses them: a video belongs to a character).
 */
export function useStoryImages(): StoryImageCandidates {
  const [s, setS] = useState<State>(EMPTY);
  const busy = useRef(false);

  const load = useCallback(async (more: boolean, cursor: string | null) => {
    if (busy.current) return;
    busy.current = true;
    setS((p) => ({ ...p, loading: !more, loadingMore: more, error: null }));
    try {
      const q = new URLSearchParams({ status: "succeeded", limit: String(PAGE) });
      if (more && cursor) q.set("cursor", cursor);
      const res = await api<{ data: Generation[]; nextCursor: string | null }>(`/api/v1/generations?${q}`);
      const items: StoryImageChoice[] = res.data
        .filter((g) => g.characterId)
        .flatMap((g) =>
          g.images.map((im) => ({
            imageId: im.id,
            generationId: g.id,
            thumbnailUrl: im.thumbnailUrl,
            label: `Image ${im.position + 1} of “${[...g.prompt].slice(0, 60).join("")}”`,
          })),
        );
      setS((p) => ({ ...EMPTY, items: more ? [...p.items, ...items] : items, loaded: true, cursor: res.nextCursor }));
    } catch (e) {
      setS((p) => ({ ...p, loading: false, loadingMore: false, error: message(e) }));
    } finally {
      busy.current = false;
    }
  }, []);

  return {
    items: s.items,
    // Not loaded yet counts as loading, so the dialog never flashes "nothing here" before the first answer.
    loading: s.loading || (!s.loaded && !s.error),
    error: s.error,
    onRetry: () => void load(false, null),
    hasMore: !!s.cursor,
    loadingMore: s.loadingMore,
    onLoadMore: () => void load(true, s.cursor),
    onOpen: () => {
      if (!s.loaded && !s.loading) void load(false, null);
    },
  };
}
