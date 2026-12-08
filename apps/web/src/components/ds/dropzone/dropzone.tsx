"use client";
import { Check, ImagePlus, RotateCcw, X } from "lucide-react";
import { useId, useRef, useState, type ClipboardEvent, type DragEvent, type ReactNode } from "react";
import type { ComponentProps } from "react";
import { cn } from "../_internal/cn";
import { IconButton } from "../icon-button/icon-button";
import { ImageFrame } from "../image-frame/image-frame";
import { Progress } from "../progress/progress";
import { Spinner } from "../spinner/spinner";
import { testIdAttr, type TestIdProp } from "../_internal/test-id";
import { formatBytes, validateFiles, type FileRules, type Rejection } from "./validate";

export type DropzoneProps = TestIdProp &
  FileRules & {
    /** Visible title inside the zone; also the accessible name. */
    label: string;
    hint?: ReactNode;
    multiple?: boolean;
    disabled?: boolean;
    /** Files already picked (for maxFiles). */
    count?: number;
    /** Called with the files that passed, and the ones that did not (also announced). */
    onFiles: (accepted: File[], rejected: Rejection[]) => void;
    /** data-testid on the hidden native <input type=file> (Playwright setInputFiles targets it). */
    inputTestId?: string;
    name?: string;
    className?: string;
  };

/**
 * Drop, click, Enter/Space or paste to add files. The real control is a native file input
 * (hidden, still in the DOM for setInputFiles); rejections are read out via aria-live.
 */
export function Dropzone({
  label,
  hint,
  accept = [],
  maxSizeBytes,
  maxFiles,
  count = 0,
  multiple = true,
  disabled,
  onFiles,
  inputTestId,
  name,
  className,
  testId,
  ...rest
}: DropzoneProps & Omit<ComponentProps<"div">, keyof DropzoneProps>) {
  const input = useRef<HTMLInputElement>(null);
  const [over, setOver] = useState(false);
  // `n` changes on every pick so the live region's text node is replaced even when the message is
  // identical (a second identical rejection must be announced too).
  const [message, setMessage] = useState({ text: "", n: 0 });
  const hintId = useId();

  const take = (list: FileList | File[] | null | undefined) => {
    const files = Array.from(list ?? []);
    if (!files.length) return;
    const { accepted, rejected } = validateFiles(files, { accept, maxSizeBytes, maxFiles }, count);
    const parts: string[] = [];
    if (accepted.length) parts.push(`${accepted.length} file${accepted.length === 1 ? "" : "s"} added.`);
    if (rejected.length) parts.push(`${rejected.length} not added: ${rejected.map((r) => r.reason).join("; ")}.`);
    setMessage((m) => ({ text: parts.join(" "), n: m.n + 1 }));
    onFiles(accepted, rejected);
  };

  const open = () => !disabled && input.current?.click();

  return (
    <div {...testIdAttr(testId)} {...rest} className={className}>
      {/* The whole zone takes clicks, drops and pastes; the native <button> inside is the keyboard
          and screen-reader target (Enter/Space click it, the click bubbles up to the zone). */}
      <div
        onClick={open}
        onPaste={(e: ClipboardEvent) => !disabled && take(e.clipboardData?.files)}
        onDragOver={(e: DragEvent) => {
          e.preventDefault();
          if (!disabled) setOver(true);
        }}
        onDragLeave={() => setOver(false)}
        onDrop={(e: DragEvent) => {
          e.preventDefault();
          setOver(false);
          if (!disabled) take(e.dataTransfer?.files);
        }}
        className={cn(
          "focus-ring-within flex cursor-pointer flex-col items-center justify-center gap-2 rounded-2xl border-2 border-dashed px-6 py-10 text-center transition-colors duration-fast",
          // Disabled: only the (exempt) button text dims; the hint stays readable (AA).
          disabled ? "cursor-not-allowed border-line" : over ? "border-accent bg-accent-subtle" : "border-line-control hover:bg-surface-2",
        )}
      >
        <ImagePlus aria-hidden className={cn("h-6 w-6", disabled ? "text-fg-disabled" : "text-accent")} />
        <button
          type="button"
          disabled={disabled}
          aria-describedby={hint ? hintId : undefined}
          className="text-sm font-medium text-fg underline-offset-4 hover:underline focus-visible:outline-none disabled:cursor-not-allowed disabled:text-fg-disabled disabled:no-underline"
        >
          {label}
        </button>
        {hint && (
          <span id={hintId} className="text-caption text-muted">
            {hint}
          </span>
        )}
        {maxSizeBytes != null && <span className="text-caption text-muted">Up to {formatBytes(maxSizeBytes)} each</span>}
      </div>
      <input
        ref={input}
        type="file"
        className="sr-only"
        tabIndex={-1}
        aria-hidden
        name={name}
        multiple={multiple}
        disabled={disabled}
        accept={accept.join(",") || undefined}
        data-testid={inputTestId}
        onChange={(e) => {
          take(e.target.files);
          e.target.value = "";
        }}
      />
      <p aria-live="polite" role="status" className="sr-only">
        <span key={message.n}>{message.text}</span>
      </p>
    </div>
  );
}

export type UploadItem = {
  key: string;
  name: string;
  previewUrl?: string | null;
  /**
   * `queued` waits, `preparing` is being processed in the browser (resize), `ready` is prepared and
   * waits for the upload, `uploading` shows a bar, `done` is stored, `error` failed. The value is also
   * the item's `data-status` (a test hook).
   */
  status: "queued" | "preparing" | "ready" | "uploading" | "done" | "error";
  /** 0..100 while uploading. */
  progress?: number;
  error?: string;
  /** Short line under the name ("312 KB"). */
  note?: string;
  /** Show the remove button for this item (default true when `onRemove` is given). */
  removable?: boolean;
  testId?: string;
};

export type UploadGridProps = TestIdProp & {
  items: UploadItem[];
  onRemove?: (key: string) => void;
  onRetry?: (key: string) => void;
  className?: string;
};

const STATUS_PILL: Partial<Record<UploadItem["status"], { label: string; tone: string; spin?: boolean; icon?: typeof Check }>> = {
  preparing: { label: "Preparing", tone: "text-fg", spin: true },
  ready: { label: "Ready", tone: "text-info-fg", icon: Check },
  uploading: { label: "Uploading", tone: "text-fg", spin: true },
  done: { label: "Uploaded", tone: "text-ok-fg", icon: Check },
};

/** Thumbnails of picked files with per-file status, progress, errors, retry and remove. */
export function UploadGrid({ items, onRemove, onRetry, className, testId, ...rest }: UploadGridProps & Omit<ComponentProps<"ul">, keyof UploadGridProps>) {
  if (!items.length) return null;
  return (
    <ul role="list" aria-label="Selected photos" {...testIdAttr(testId)} {...rest} className={cn("grid grid-cols-3 gap-3 sm:grid-cols-4 md:grid-cols-6", className)}>
      {items.map((it) => {
        const pill = STATUS_PILL[it.status];
        const PillIcon = pill?.icon;
        return (
          <li key={it.key} className="min-w-0 space-y-1.5" data-testid={it.testId} data-status={it.status}>
            <ImageFrame
              src={it.previewUrl}
              alt=""
              radius="md"
              state={it.status === "error" && !it.previewUrl ? "error" : it.previewUrl ? "ready" : "loading"}
              errorLabel={`${it.name} failed`}
              className="ring-1 ring-line"
              slotProps={{ img: { className: cn(it.status === "error" && "opacity-40 grayscale", (it.status === "preparing" || it.status === "uploading") && "opacity-70") } }}
              topRight={
                <span className="flex gap-1">
                  {it.status === "error" && onRetry && <IconButton icon={RotateCcw} size="sm" variant="secondary" label={`Retry ${it.name}`} onClick={() => onRetry(it.key)} />}
                  {onRemove && it.removable !== false && <IconButton icon={X} size="sm" variant="secondary" label={`Remove ${it.name}`} onClick={() => onRemove(it.key)} />}
                </span>
              }
              bottomLeft={
                pill ? (
                  <span className={cn("inline-flex items-center gap-1 rounded-pill border border-line-strong bg-bg/75 px-1.5 py-0.5 text-caption backdrop-blur-md", pill.tone)}>
                    {pill.spin ? <Spinner size="xs" label="" /> : PillIcon ? <PillIcon aria-hidden className="h-3 w-3" /> : null}
                    {pill.label}
                    {it.status === "uploading" && it.progress != null ? ` ${it.progress}%` : ""}
                  </span>
                ) : undefined
              }
            />
            {it.status === "uploading" && <Progress size="xs" value={it.progress} label={`Uploading ${it.name}`} />}
            {it.status === "error" && (
              <p className="truncate text-caption text-bad" title={it.error}>
                {it.error ?? "Upload failed"}
              </p>
            )}
            {it.status !== "error" && (
              <p className="truncate text-caption text-muted" title={it.name}>
                {it.note ?? it.name}
              </p>
            )}
          </li>
        );
      })}
    </ul>
  );
}
