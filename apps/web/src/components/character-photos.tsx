"use client";
import { Star, Trash2 } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { PhotoDropzone, UploadGrid } from "@/components/photo-dropzone";
import { Button } from "@/components/ui/button";
import { Badge, Card, Skeleton } from "@/components/ui/misc";
import { useApi } from "@/hooks/use-api";
import { usePhotoUploads } from "@/hooks/use-photo-uploads";
import { api, toastError } from "@/lib/api";
import type { Character, Photo } from "@/lib/api-types";

export function CharacterPhotos({ character, onChanged }: { character: Character; onChanged: () => void }) {
  const { data, reload } = useApi<{ data: Photo[] }>(`/api/v1/characters/${character.id}/photos`);
  const uploads = usePhotoUploads();
  const [uploading, setUploading] = useState(false);
  const photos = data?.data ?? [];
  const pendingReady = uploads.items.filter((i) => i.status === "ready").length;
  const referenceId = photos.find((p) => p.status === "uploaded" || p.status === "accepted")?.id;

  async function upload() {
    setUploading(true);
    try {
      const done = await uploads.uploadAll(character.id);
      if (done.length) toast.success(`${done.length} photo${done.length === 1 ? "" : "s"} added`);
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
        <ul className="grid grid-cols-3 gap-2" data-testid="photo-list">
          {photos.map((p) => (
            <li key={p.id} className="group relative aspect-square overflow-hidden rounded-xl border border-line bg-bg-elev">
              {p.thumbnailUrl && (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={p.thumbnailUrl} alt="" className="h-full w-full object-cover" />
              )}
              {p.id === referenceId && (
                <Badge tone="accent" className="dark absolute left-1.5 top-1.5 bg-black/60 px-1.5" title="Used as the face reference">
                  <Star className="h-2.5 w-2.5" /> Ref
                </Badge>
              )}
              {p.status === "rejected" && (
                <Badge tone="bad" className="dark absolute bottom-1.5 left-1.5">
                  {p.rejectReason ?? "Rejected"}
                </Badge>
              )}
              <button
                aria-label="Delete photo"
                onClick={() => remove(p)}
                className="absolute right-1.5 top-1.5 grid h-6 w-6 place-items-center rounded-full bg-black/70 text-white opacity-0 transition group-hover:opacity-100 focus:opacity-100"
              >
                <Trash2 className="h-3 w-3" />
              </button>
            </li>
          ))}
        </ul>
      )}
      <PhotoDropzone compact onFiles={uploads.addFiles} disabled={uploading || photos.length + uploads.items.length >= 20} />
      <UploadGrid items={uploads.items} onRemove={uploading ? undefined : uploads.remove} />
      {pendingReady > 0 && (
        <Button className="w-full" onClick={upload} loading={uploading}>
          Upload {pendingReady} photo{pendingReady === 1 ? "" : "s"}
        </Button>
      )}
      <p className="text-xs leading-relaxed text-subtle">The earliest photo (marked Ref) is the face the generator copies.</p>
    </Card>
  );
}
