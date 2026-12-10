"use client";
import { Clapperboard, MessageSquareText, RotateCw, Star, Trash2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { cn } from "@/components/ds/_internal/cn";
import { Alert } from "@/components/ds/alert/alert";
import { Badge } from "@/components/ds/badge/badge";
import { Button } from "@/components/ds/button/button";
import { Card, CardHeader } from "@/components/ds/card/card";
import { ConfirmDialog } from "@/components/ds/dialog/confirm-dialog";
import { IconButton } from "@/components/ds/icon-button/icon-button";
import { ImageFrame } from "@/components/ds/image-frame/image-frame";
import { LinkButton } from "@/components/ds/link-button/link-button";
import { Skeleton } from "@/components/ds/skeleton/skeleton";
import { StatusBadge } from "@/components/ds/status-badge/status-badge";
import { notify } from "@/components/ds/toast/toast";
import { LoadError } from "@/components/load-error";
import { PhotoDropzone, PhotoUploadGrid } from "@/components/photo-uploader";
import { useTalkingEnabled, useVideosEnabled } from "@/components/video/video-feature";
import { useApi } from "@/hooks/use-api";
import { usePhotoPolling } from "@/hooks/use-photo-polling";
import { usePhotoUploads } from "@/hooks/use-photo-uploads";
import { api, toastError } from "@/lib/api";
import type { Character, Photo } from "@/lib/api-types";
import { MAX_PHOTOS_PER_CHARACTER } from "@/lib/schemas";
import { PHOTO_STATUS, isChecking, photoBadgeKey, photoBadgeTitle } from "@/lib/ui-config/photo-status";

/** Status of one photo's face check. data-* attributes are the stable test hooks. */
function PhotoStatusBadge({ photo }: { photo: Photo }) {
  return (
    <span className="inline-flex min-w-0 max-w-full items-center gap-1">
      <StatusBadge
        status={photoBadgeKey(photo)}
        config={PHOTO_STATUS}
        testId="photo-status"
        data-status={photo.status}
        data-reason={photo.rejectReason ?? ""}
        data-error={photo.status === "uploaded" && photo.analysisError ? photo.analysisError : undefined}
        title={photoBadgeTitle(photo)}
        className="min-w-0"
      />
      {photo.status === "accepted" && photo.role === "holdout" && (
        <Badge title="Kept aside to score generated images; never used as the face reference" testId="photo-holdout" className="shrink-0">
          Holdout
        </Badge>
      )}
    </span>
  );
}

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
  const { data, error, reload } = useApi<{ data: Photo[] }>(`/api/v1/characters/${character.id}/photos`);
  const videosOn = useVideosEnabled();
  const talkingOn = useTalkingEnabled();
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
      if (done.length) notify.success(`${done.length} photo${done.length === 1 ? "" : "s"} added`, { description: "Checking the faces now." });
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
    try {
      await api(`/api/v1/characters/${character.id}/photos/${p.id}`, { method: "DELETE" });
    } catch (e) {
      toastError(e);
      throw e;
    }
    await reload();
    onChanged();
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
    <Card className="h-fit space-y-4">
      <CardHeader
        title="Reference photos"
        className="mb-0"
        actions={
          <span className="font-mono text-caption text-muted">
            {data ? photos.length : "–"}/{MAX_PHOTOS_PER_CHARACTER}
          </span>
        }
      />
      {error && !data ? (
        <LoadError error={error} onRetry={reload} />
      ) : !data ? (
        <div className="grid grid-cols-3 gap-2" aria-busy>
          {Array.from({ length: 3 }).map((_, i) => (
            <Skeleton key={i} shape="image" />
          ))}
        </div>
      ) : (
        <ul className="grid grid-cols-3 gap-x-2 gap-y-3 sm:grid-cols-4 xl:grid-cols-2" data-testid="photo-list">
          {photos.map((p) => (
            <li key={p.id} className="group min-w-0 space-y-1.5" data-photo-id={p.id} data-status={p.status}>
              <ImageFrame
                src={p.thumbnailUrl}
                alt=""
                radius="md"
                state={p.thumbnailUrl ? "ready" : "empty"}
                className="ring-1 ring-line"
                slotProps={{ img: { className: cn(p.status === "rejected" && "opacity-50 grayscale") } }}
                topLeft={
                  p.isReference ? (
                    <Badge tone="accent" icon={Star} className="border-accent/40 bg-bg/75 backdrop-blur-md" title="The face the generator copies" testId="photo-ref">
                      Ref
                    </Badge>
                  ) : undefined
                }
                topRight={
                  <ConfirmDialog
                    title="Delete this photo?"
                    description="The file is removed from storage."
                    confirmLabel="Delete"
                    tone="danger"
                    onConfirm={() => remove(p)}
                    trigger={
                      <IconButton
                        icon={Trash2}
                        label="Delete photo"
                        size="sm"
                        variant="secondary"
                        className="opacity-0 transition-opacity duration-fast focus:opacity-100 group-hover:opacity-100 pointer-coarse:opacity-100 data-[state=open]:opacity-100"
                      />
                    }
                  />
                }
              />
              <div className="flex min-w-0 items-center justify-between gap-1">
                <PhotoStatusBadge photo={p} />
                {p.status === "accepted" && videosOn && (
                  <LinkButton
                    href={`/videos/new?characterId=${character.id}&photoId=${p.id}`}
                    variant="ghost"
                    size="sm"
                    leadingIcon={Clapperboard}
                    aria-label="Animate photo"
                    title="Make a short video from this photo"
                    testId="photo-animate"
                    className="h-6 w-6 shrink-0 px-0"
                  />
                )}
                {p.status === "accepted" && talkingOn && (
                  <LinkButton
                    href={`/videos/talk?characterId=${character.id}&photoId=${p.id}`}
                    variant="ghost"
                    size="sm"
                    leadingIcon={MessageSquareText}
                    aria-label="Make this photo talk"
                    title="Make a talking video from this photo"
                    testId="photo-talk"
                    className="h-6 w-6 shrink-0 px-0"
                  />
                )}
                {(p.status === "rejected" || (p.status === "uploaded" && p.analysisError)) && (
                  <IconButton
                    icon={RotateCw}
                    label="Re-check photo"
                    title="Run the face check on this photo again"
                    size="sm"
                    onClick={() => recheck(p)}
                    loading={rechecking === p.id}
                    testId="photo-recheck"
                    className="h-6 w-6 shrink-0"
                  />
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
      {stalled && (
        <Alert
          tone="warn"
          testId="photo-check-stalled"
          actions={
            <Button size="sm" variant="secondary" onClick={retry}>
              Retry
            </Button>
          }
        >
          <span>Still checking. Is the worker running?</span>
        </Alert>
      )}
      <PhotoDropzone onFiles={uploads.addFiles} disabled={!data || uploading || photos.length + uploads.items.length >= MAX_PHOTOS_PER_CHARACTER} />
      <PhotoUploadGrid items={uploads.items} onRemove={uploading ? undefined : uploads.remove} />
      {pendingReady > 0 && (
        <Button fullWidth onClick={upload} loading={uploading}>
          Upload {pendingReady} photo{pendingReady === 1 ? "" : "s"}
        </Button>
      )}
      <p className="text-caption text-muted">
        Each photo is checked for one clear face of this person. The best accepted photo (marked Ref) is the face the generator copies.
      </p>
    </Card>
  );
}
