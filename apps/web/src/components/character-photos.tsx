"use client";
import { RotateCw, Star, Trash2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { PhotoDropzone, UploadGrid } from "@/components/photo-dropzone";
import { PhotoStatusBadge, isChecking } from "@/components/photo-status-badge";
import { Button } from "@/components/ui/button";
import { Badge, Card, Skeleton } from "@/components/ui/misc";
import { useApi } from "@/hooks/use-api";
import { usePhotoPolling } from "@/hooks/use-photo-polling";
import { usePhotoUploads } from "@/hooks/use-photo-uploads";
import { api, toastError } from "@/lib/api";
import type { Character, Photo } from "@/lib/api-types";

export function CharacterPhotos({
  character,
  onChanged,
  refreshKey = 0,
}: {
  character: Character;
  onChanged: () => void;
  /** Bump to reload the list (e.g. after "Re-analyze all" in the header). */
  refreshKey?: number;
}) {
  const { data, reload } = useApi<{ data: Photo[] }>(`/api/v1/characters/${character.id}/photos`);
  const uploads = usePhotoUploads();
  const [uploading, setUploading] = useState(false);
  const [rechecking, setRechecking] = useState<string | null>(null);
  const photos = data?.data ?? [];
  const pendingReady = uploads.items.filter((i) => i.status === "ready").length;
  const checking = photos.filter(isChecking).length;
  const { stalled, retry } = usePhotoPolling(checking, reload, onChanged);

  // Reconcile the header with the list: when the verdict lands between the character load and the
  // photo-list load, the list is already settled (no pending -> settled transition ever fires) while
  // the character still says "checking". Same the other way round (photos re-queued elsewhere).
  const characterChecking = character.photos.analyzing;
  const reconciledFor = useRef<unknown>(null);
  useEffect(() => {
    if (!data || reconciledFor.current === data) return;
    reconciledFor.current = data;
    if ((checking === 0) !== (characterChecking === 0)) onChanged();
    // Only when a new list arrives; a character reload alone must not trigger another one.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data]);

  const firstKey = useRef(refreshKey);
  useEffect(() => {
    if (refreshKey !== firstKey.current) void reload();
  }, [refreshKey, reload]);

  async function upload() {
    setUploading(true);
    try {
      const done = await uploads.uploadAll(character.id);
      if (done.length) toast.success(`${done.length} photo${done.length === 1 ? "" : "s"} added`, { description: "Checking the faces now." });
      uploads.clearUploaded();
      await reload();
      onChanged();
    } catch (e) {
      toastError(e);
    } finally {
      setUploading(false);
    }
  }

  async function remove(p: Photo) {
    if (!confirm("Delete this photo? The file is removed from storage.")) return;
    try {
      await api(`/api/v1/characters/${character.id}/photos/${p.id}`, { method: "DELETE" });
      await reload();
      onChanged();
    } catch (e) {
      toastError(e);
    }
  }

  async function recheck(p: Photo) {
    setRechecking(p.id);
    try {
      await api(`/api/v1/characters/${character.id}/photos/analyze`, { method: "POST", json: { photoIds: [p.id] } });
      await reload();
      onChanged();
    } catch (e) {
      toastError(e);
    } finally {
      setRechecking(null);
    }
  }

  return (
    <Card className="h-fit space-y-4 p-5">
      <div className="flex items-baseline justify-between">
        <h2 className="text-sm font-semibold">Reference photos</h2>
        <span className="text-xs text-subtle">{photos.length}/20</span>
      </div>
      {!data ? (
        <div className="grid grid-cols-3 gap-2">
          {Array.from({ length: 3 }).map((_, i) => (
            <Skeleton key={i} className="aspect-square" />
          ))}
        </div>
      ) : (
        <ul className="grid grid-cols-3 gap-x-2 gap-y-3" data-testid="photo-list">
          {photos.map((p) => (
            <li key={p.id} className="min-w-0 space-y-1.5" data-photo-id={p.id} data-status={p.status}>
              <div className="group relative aspect-square overflow-hidden rounded-xl border border-line bg-bg-elev">
                {p.thumbnailUrl && (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img
                    src={p.thumbnailUrl}
                    alt=""
                    className={p.status === "rejected" ? "h-full w-full object-cover opacity-50 grayscale" : "h-full w-full object-cover"}
                  />
                )}
                {p.isReference && (
                  <Badge
                    tone="accent"
                    className="dark absolute left-1.5 top-1.5 bg-black/60 px-1.5"
                    title="The face the generator copies"
                    data-testid="photo-ref"
                  >
                    <Star className="h-2.5 w-2.5" /> Ref
                  </Badge>
                )}
                <button
                  aria-label="Delete photo"
                  onClick={() => remove(p)}
                  className="absolute right-1.5 top-1.5 grid h-6 w-6 place-items-center rounded-full bg-black/70 text-white opacity-0 transition group-hover:opacity-100 focus:opacity-100"
                >
                  <Trash2 className="h-3 w-3" />
                </button>
              </div>
              <div className="flex min-w-0 items-center justify-between gap-1">
                <PhotoStatusBadge photo={p} />
                {(p.status === "rejected" || (p.status === "uploaded" && p.analysisError)) && (
                  <button
                    type="button"
                    onClick={() => recheck(p)}
                    disabled={rechecking === p.id}
                    aria-label="Re-check photo"
                    title="Run the face check on this photo again"
                    data-testid="photo-recheck"
                    className="grid h-5 w-5 shrink-0 place-items-center rounded-full text-muted transition hover:bg-surface-2 hover:text-fg disabled:opacity-50"
                  >
                    <RotateCw className={rechecking === p.id ? "h-3 w-3 animate-spin" : "h-3 w-3"} />
                  </button>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
      {stalled && (
        <div className="flex items-center justify-between gap-3 rounded-xl border border-warn/30 bg-warn/10 p-3 text-xs text-warn" data-testid="photo-check-stalled">
          <span>Still checking. Is the worker running?</span>
          <Button size="sm" variant="secondary" onClick={retry}>
            Retry
          </Button>
        </div>
      )}
      <PhotoDropzone compact onFiles={uploads.addFiles} disabled={uploading || photos.length + uploads.items.length >= 20} />
      <UploadGrid items={uploads.items} onRemove={uploading ? undefined : uploads.remove} />
      {pendingReady > 0 && (
        <Button className="w-full" onClick={upload} loading={uploading}>
          Upload {pendingReady} photo{pendingReady === 1 ? "" : "s"}
        </Button>
      )}
      <p className="text-xs leading-relaxed text-subtle">
        Each photo is checked for one clear face of this person. The best accepted photo (marked Ref) is the face the generator copies.
      </p>
    </Card>
  );
}
