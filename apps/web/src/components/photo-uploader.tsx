"use client";
import { AlertCircle, Check, X } from "lucide-react";
import { cn } from "@/components/ds/_internal/cn";
import { Button } from "@/components/ds/button/button";
import { Dropzone, UploadGrid, type UploadItem as GridItem } from "@/components/ds/dropzone/dropzone";
import { Spinner } from "@/components/ds/spinner/spinner";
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

const QUICK_STATUS_TEXT: Record<UploadItem["status"], string> = {
  resizing: "Preparing…",
  ready: "Ready",
  uploading: "Uploading…",
  uploaded: "Uploaded",
  failed: "Can't use this photo",
};

/**
 * The one photo of Create's "One photo" choice, as a compact row: thumbnail, name, status, Remove.
 * Nothing sits on top of the photo. Keeps the grid's hooks (upload-grid > li[data-status]) for the tests.
 */
export function QuickPhotoPreview({ item, onRemove }: { item: UploadItem; onRemove?: (key: string) => void }) {
  const failed = item.status === "failed";
  const busy = item.status === "resizing" || item.status === "uploading";
  const size = item.status === "ready" && item.prepared ? fmtKb(item.prepared.blob.size) : null;
  return (
    <ul data-testid="upload-grid" aria-label="Your photo">
      <li data-status={STATUS[item.status]} className="flex items-center gap-3 rounded-card border border-line p-2 pr-3">
        {/* eslint-disable-next-line @next/next/no-img-element -- a local blob: preview */}
        <img src={item.previewUrl} alt="" className="h-14 w-14 shrink-0 rounded-control object-cover" />
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-medium text-fg">{item.name}</p>
          <p className={cn("flex items-center gap-1.5 text-caption", failed ? "text-bad" : "text-muted")}>
            {busy ? <Spinner size="sm" label="" /> : failed ? <AlertCircle aria-hidden className="h-3.5 w-3.5" /> : <Check aria-hidden className="h-3.5 w-3.5 text-ok" />}
            <span>
              {failed && item.error ? item.error : QUICK_STATUS_TEXT[item.status]}
              {item.status === "uploading" && item.progress > 0 ? ` ${Math.round(item.progress)}%` : ""}
              {size ? ` · ${size}` : ""}
            </span>
          </p>
        </div>
        {onRemove && item.status !== "uploading" && item.status !== "uploaded" && (
          <Button variant="ghost" size="sm" leadingIcon={X} onClick={() => onRemove(item.key)} testId="quick-photo-remove">
            Remove
          </Button>
        )}
      </li>
    </ul>
  );
}
