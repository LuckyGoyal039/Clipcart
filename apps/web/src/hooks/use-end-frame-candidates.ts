"use client";
import { useCallback, useRef, useState } from "react";
import type { EndFrameCandidates, EndFrameChoice, EndPickerTab } from "@/components/video/end-frame-picker";
import { api } from "@/lib/api";
import type { Generation, Photo } from "@/lib/api-types";

const PAGE = 24;

type TabState = { items: EndFrameChoice[]; loaded: boolean; loading: boolean; loadingMore: boolean; error: string | null; cursor: string | null };
const EMPTY: TabState = { items: [], loaded: false, loading: false, loadingMore: false, error: null, cursor: null };

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * The end frame picker's lists for one character (V3), fetched lazily: nothing loads until the picker first opens.
 * Photos: the character's accepted photos (one call, no cursor). Generated: its succeeded generations, 24 per page
 * with a cursor, flattened to their images.
 */
export function useEndFrameCandidates(characterId: string | null): EndFrameCandidates {
  const [tab, setTab] = useState<EndPickerTab>("photos");
  const [photos, setPhotos] = useState<TabState>(EMPTY);
  const [generated, setGenerated] = useState<TabState>(EMPTY);
  const busy = useRef({ photos: false, generated: false });

  const loadPhotos = useCallback(async () => {
    if (!characterId || busy.current.photos) return;
    busy.current.photos = true;
    setPhotos((s) => ({ ...s, loading: true, error: null }));
    try {
      const res = await api<{ data: Photo[] }>(`/api/v1/characters/${characterId}/photos`);
      const items: EndFrameChoice[] = res.data
        .filter((p) => p.status === "accepted")
        .map((p, i) => ({ kind: "character_photo", photoId: p.id, thumbnailUrl: p.thumbnailUrl, label: `Photo ${i + 1}` }));
      setPhotos({ ...EMPTY, items, loaded: true });
    } catch (e) {
      setPhotos((s) => ({ ...s, loading: false, error: message(e) }));
    } finally {
      busy.current.photos = false;
    }
  }, [characterId]);

  const loadGenerated = useCallback(
    async (more: boolean, cursor: string | null) => {
      if (!characterId || busy.current.generated) return;
      busy.current.generated = true;
      setGenerated((s) => ({ ...s, loading: !more, loadingMore: more, error: null }));
      try {
        const q = new URLSearchParams({ characterId, status: "succeeded", limit: String(PAGE) });
        if (more && cursor) q.set("cursor", cursor);
        const res = await api<{ data: Generation[]; nextCursor: string | null }>(`/api/v1/generations?${q}`);
        const items: EndFrameChoice[] = res.data.flatMap((g) =>
          g.images.map((im) => ({
            kind: "generation_image" as const,
            imageId: im.id,
            thumbnailUrl: im.thumbnailUrl,
            label: `Image ${im.position + 1} of “${[...g.prompt].slice(0, 60).join("")}”`,
          })),
        );
        setGenerated((s) => ({ ...EMPTY, items: more ? [...s.items, ...items] : items, loaded: true, cursor: res.nextCursor }));
      } catch (e) {
        setGenerated((s) => ({ ...s, loading: false, loadingMore: false, error: message(e) }));
      } finally {
        busy.current.generated = false;
      }
    },
    [characterId],
  );

  const ensure = useCallback(
    (t: EndPickerTab) => {
      if (t === "photos" && !photos.loaded && !photos.loading) void loadPhotos();
      if (t === "generated" && !generated.loaded && !generated.loading) void loadGenerated(false, null);
    },
    [photos.loaded, photos.loading, generated.loaded, generated.loading, loadPhotos, loadGenerated],
  );

  const cur = tab === "photos" ? photos : generated;
  return {
    tab,
    onTabChange: (t) => {
      setTab(t);
      ensure(t);
    },
    items: cur.items,
    // Not loaded yet counts as loading, so the dialog never flashes "nothing here" before the first answer.
    loading: cur.loading || (!cur.loaded && !cur.error),
    error: cur.error,
    onRetry: () => (tab === "photos" ? void loadPhotos() : void loadGenerated(false, null)),
    hasMore: tab === "generated" && !!generated.cursor,
    loadingMore: tab === "generated" && generated.loadingMore,
    onLoadMore: () => void loadGenerated(true, generated.cursor),
    onOpen: () => ensure(tab),
  };
}
