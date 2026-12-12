"use client";
import { Dropzone, UploadGrid, type UploadItem as GridItem } from "@/components/ds/dropzone/dropzone";
import { notify } from "@/components/ds/toast/toast";
import type { UploadItem } from "@/hooks/use-photo-uploads";

/** What the browser resizer accepts (lib/resize.ts). */
export const PHOTO_ACCEPT = ["image/jpeg", "image/png", "image/webp"];

const fmtKb = (b: number) => (b > 1024 * 1024 ? `${(b / 1024 / 1024).toFixed(1)} MB` : `${Math.round(b / 1024)} KB`);

/** The design-system Dropzone wired for photos: native `photo-input`, rejected files are shown as a toast too. */
export function PhotoDropzone({
  onFiles,
  disabled,
  multiple = true,
  label = multiple ? "Drop photos here or browse" : "Drop a photo here or browse",
  className,
}: {
  onFiles: (files: File[]) => void;
  disabled?: boolean;
  /** false: one photo (the "One photo" choice on Create). */
  multiple?: boolean;
  label?: string;
  className?: string;
}) {
  return (
    <Dropzone
      label={label}
      hint={`JPEG, PNG or WebP · at least 256 × 256 px · max 5 MB${multiple ? " each" : ""}`}
      accept={PHOTO_ACCEPT}
      multiple={multiple}
      className={className}
      disabled={disabled}
      inputTestId="photo-input"
      testId="photo-dropzone"
      onFiles={(accepted, rejected) => {
        if (accepted.length) onFiles(accepted);
        if (rejected.length) notify.error(`${rejected.length} file${rejected.length === 1 ? "" : "s"} not added`, { description: rejected.map((r) => r.reason).join(" · ") });
      }}
    />
  );
}

const STATUS: Record<UploadItem["status"], GridItem["status"]> = {
  resizing: "preparing",
  ready: "ready",
  uploading: "uploading",
  uploaded: "done",
  failed: "error",
};

/** Picked photos (test id upload-grid; each item's data-status is "ready" once it can be uploaded). */
export function PhotoUploadGrid({ items, onRemove }: { items: UploadItem[]; onRemove?: (key: string) => void }) {
  return (
    <UploadGrid
      testId="upload-grid"
      className="sm:grid-cols-4 md:grid-cols-5"
      onRemove={onRemove}
      items={items.map((it) => ({
        key: it.key,
        name: it.name,
        previewUrl: it.previewUrl,
        status: STATUS[it.status],
        progress: it.progress,
        error: it.error,
        note: it.status === "ready" && it.prepared ? fmtKb(it.prepared.blob.size) : undefined,
        removable: it.status !== "uploading" && it.status !== "uploaded",
      }))}
    />
  );
}
