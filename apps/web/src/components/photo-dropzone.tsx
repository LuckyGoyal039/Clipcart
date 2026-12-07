"use client";
import { AlertCircle, Check, ImagePlus, Loader2, X } from "lucide-react";
import { useRef, useState } from "react";
import type { UploadItem } from "@/hooks/use-photo-uploads";
import { cn } from "@/lib/cn";

export function PhotoDropzone({
  onFiles,
  disabled,
  compact,
}: {
  onFiles: (files: FileList | File[]) => void;
  disabled?: boolean;
  compact?: boolean;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [over, setOver] = useState(false);
  return (
    <div
      role="button"
      tabIndex={0}
      aria-disabled={disabled}
      onClick={() => !disabled && inputRef.current?.click()}
      onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && !disabled && inputRef.current?.click()}
      onDragOver={(e) => {
        e.preventDefault();
        setOver(true);
      }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => {
        e.preventDefault();
        setOver(false);
        if (!disabled && e.dataTransfer.files.length) onFiles(e.dataTransfer.files);
      }}
      className={cn(
        "group relative flex cursor-pointer flex-col items-center justify-center rounded-2xl border border-dashed text-center transition",
        compact ? "px-4 py-6" : "px-6 py-12",
        over ? "border-accent bg-accent/5" : "border-line-strong bg-surface/50 hover:border-accent/60 hover:bg-surface",
        disabled && "pointer-events-none opacity-50",
      )}
      data-testid="photo-dropzone"
    >
      <div className="mb-3 grid h-12 w-12 place-items-center rounded-2xl border border-line bg-surface-2 text-accent transition group-hover:scale-105">
        <ImagePlus className="h-5 w-5" />
      </div>
      <p className="text-sm font-medium">
        Drop photos here or <span className="text-accent">browse</span>
      </p>
      <p className="mt-1 text-xs text-subtle">JPEG, PNG or WebP · resized in your browser to 1536 px · max 5 MB each</p>
      <input
        ref={inputRef}
        type="file"
        accept="image/jpeg,image/png,image/webp"
        multiple
        className="hidden"
        data-testid="photo-input"
        onChange={(e) => {
          if (e.target.files?.length) onFiles(e.target.files);
          e.target.value = "";
        }}
      />
    </div>
  );
}

const fmtKb = (b: number) => (b > 1024 * 1024 ? `${(b / 1024 / 1024).toFixed(1)} MB` : `${Math.round(b / 1024)} KB`);

export function UploadGrid({ items, onRemove }: { items: UploadItem[]; onRemove?: (key: string) => void }) {
  if (items.length === 0) return null;
  return (
    <ul className="grid grid-cols-3 gap-3 sm:grid-cols-4 lg:grid-cols-5" data-testid="upload-grid">
      {items.map((it) => (
        <li key={it.key} className="group relative aspect-square overflow-hidden rounded-xl border border-line bg-surface animate-fade-up" data-status={it.status}>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={it.previewUrl} alt={it.name} className={cn("h-full w-full object-cover transition", it.status === "uploading" && "opacity-60", it.status === "failed" && "opacity-40 grayscale")} />
          <div className="dark absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/85 to-transparent px-2 pb-1.5 pt-6">
            <div className="flex items-center gap-1.5 text-[11px]">
              {it.status === "resizing" && (<><Loader2 className="h-3 w-3 animate-spin text-muted" /> <span className="text-muted">Preparing…</span></>)}
              {it.status === "ready" && (<><span className="h-1.5 w-1.5 rounded-full bg-info" /> <span className="text-muted">Ready · {it.prepared ? fmtKb(it.prepared.blob.size) : ""}</span></>)}
              {it.status === "uploading" && (<><Loader2 className="h-3 w-3 animate-spin text-accent" /> <span>Uploading {it.progress}%</span></>)}
              {it.status === "uploaded" && (<><Check className="h-3 w-3 text-ok" /> <span className="text-ok">Uploaded</span></>)}
              {it.status === "failed" && (<><AlertCircle className="h-3 w-3 text-bad" /> <span className="truncate text-bad" title={it.error}>{it.error ?? "Failed"}</span></>)}
            </div>
            {it.status === "uploading" && (
              <div className="mt-1 h-0.5 overflow-hidden rounded bg-white/10">
                <div className="h-full bg-accent transition-all" style={{ width: `${it.progress}%` }} />
              </div>
            )}
          </div>
          {onRemove && it.status !== "uploading" && it.status !== "uploaded" && (
            <button
              type="button"
              aria-label={`Remove ${it.name}`}
              onClick={() => onRemove(it.key)}
              className="absolute right-1.5 top-1.5 grid h-6 w-6 place-items-center rounded-full bg-black/70 text-white opacity-0 transition group-hover:opacity-100 focus:opacity-100"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </li>
      ))}
    </ul>
  );
}
