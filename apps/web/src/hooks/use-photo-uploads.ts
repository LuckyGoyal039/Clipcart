"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "@/lib/api";
import type { Photo, UploadTicket } from "@/lib/api-types";
import { preparePhoto, putWithProgress, type PreparedPhoto } from "@/lib/resize";
import { MAX_PHOTOS_PER_CHARACTER } from "@/lib/schemas";

export type UploadItem = {
  key: string;
  name: string;
  previewUrl: string;
  status: "resizing" | "ready" | "uploading" | "uploaded" | "failed";
  progress: number;
  error?: string;
  prepared?: PreparedPhoto;
  originalBytes: number;
};

let seq = 0;

export function usePhotoUploads() {
  const [items, setItems] = useState<UploadItem[]>([]);
  // Latest items for the callbacks and the unmount cleanup. Synced after each commit, because
  // writing a ref during render is not allowed; every reader runs after a commit anyway.
  const itemsRef = useRef(items);
  useEffect(() => {
    itemsRef.current = items;
  }, [items]);

  const patch = useCallback((key: string, p: Partial<UploadItem>) => {
    setItems((xs) => xs.map((x) => (x.key === key ? { ...x, ...p } : x)));
  }, []);

  useEffect(() => () => itemsRef.current.forEach((i) => URL.revokeObjectURL(i.previewUrl)), []);

  const addFiles = useCallback(
    (files: FileList | File[]) => {
      const list = Array.from(files).slice(0, MAX_PHOTOS_PER_CHARACTER - itemsRef.current.length);
      const fresh: UploadItem[] = list.map((f) => ({
        key: `f${++seq}`,
        name: f.name,
        previewUrl: URL.createObjectURL(f),
        status: "resizing",
        progress: 0,
        originalBytes: f.size,
      }));
      setItems((xs) => [...xs, ...fresh]);
      list.forEach(async (f, i) => {
        const key = fresh[i].key;
        try {
          const prepared = await preparePhoto(f);
          patch(key, { status: "ready", prepared });
        } catch (e) {
          patch(key, { status: "failed", error: e instanceof Error ? e.message : String(e) });
        }
      });
      return list.length;
    },
    [patch],
  );

  const remove = useCallback((key: string) => {
    setItems((xs) => {
      const it = xs.find((x) => x.key === key);
      if (it) URL.revokeObjectURL(it.previewUrl);
      return xs.filter((x) => x.key !== key);
    });
  }, []);

  const clearUploaded = useCallback(() => {
    setItems((xs) => xs.filter((x) => x.status !== "uploaded"));
  }, []);

  /** Uploads every ready item for a character. Returns the confirmed photos. */
  const uploadAll = useCallback(
    async (characterId: string): Promise<Photo[]> => {
      const ready = itemsRef.current.filter((x) => x.status === "ready" && x.prepared);
      if (ready.length === 0) return [];
      ready.forEach((r) => patch(r.key, { status: "uploading", progress: 0, error: undefined }));
      let tickets: UploadTicket[];
      try {
        const res = await api<{ uploads: UploadTicket[] }>(`/api/v1/characters/${characterId}/photos/uploads`, {
          method: "POST",
          json: {
            files: ready.map((r) => ({
              fileName: r.name.slice(0, 200),
              contentType: r.prepared!.contentType,
              sizeBytes: r.prepared!.blob.size,
            })),
          },
        });
        tickets = res.uploads;
      } catch (e) {
        ready.forEach((r) => patch(r.key, { status: "ready" }));
        throw e;
      }
      const putOk: string[] = [];
      await Promise.all(
        ready.map(async (r, i) => {
          const t = tickets[i];
          try {
            await putWithProgress(t.uploadUrl, r.prepared!.blob, t.headers, (pct) => patch(r.key, { progress: pct }));
            putOk.push(t.photoId);
          } catch (e) {
            patch(r.key, { status: "failed", error: e instanceof Error ? e.message : String(e) });
          }
        }),
      );
      if (putOk.length === 0) return [];
      const done = await api<{ photos: Photo[] }>(`/api/v1/characters/${characterId}/photos/complete`, {
        method: "POST",
        json: { photoIds: putOk },
      });
      ready.forEach((r, i) => {
        if (putOk.includes(tickets[i].photoId)) patch(r.key, { status: "uploaded", progress: 100 });
      });
      return done.photos;
    },
    [patch],
  );

  return { items, addFiles, remove, uploadAll, clearUploaded };
}
