"use client";
import { ArrowLeft, Download, Trash2 } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "@/components/ds/_internal/cn";
import { Alert } from "@/components/ds/alert/alert";
import { Button, buttonVariants } from "@/components/ds/button/button";
import { Card, CardHeader } from "@/components/ds/card/card";
import { ConfirmDialog } from "@/components/ds/dialog/confirm-dialog";
import { LinkButton } from "@/components/ds/link-button/link-button";
import { StatusBadge } from "@/components/ds/status-badge/status-badge";
import { GENERATION_STATUS } from "@/lib/ui-config/generation-status";
import { ASPECT_LABEL, MOTION_LABEL, type Video } from "@/lib/video-types";
import { VideoPlayer } from "./video-player";
import { VideoProgress } from "./video-progress";

export type VideoDetailProps = {
  video: Video;
  onCancel?: () => void;
  canceling?: boolean;
  onDelete?: () => void | Promise<void>;
  /** The player could not load the (expired) URL: refetch the video. */
  onExpired?: () => void;
  /** Fixed clock for stories. */
  now?: number;
  className?: string;
};

export const sourceHref = (v: Pick<Video, "source" | "characterId">): string | null =>
  v.source.generationId ? `/generations/${v.source.generationId}` : v.source.kind === "character_photo" ? `/characters/${v.characterId}` : null;

const fmtBytes = (n: number | null) => (n == null ? "-" : n < 1024 * 1024 ? `${Math.round(n / 1024)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);
const fmtMs = (n: number | null) => (n == null ? "-" : n < 1000 ? `${n} ms` : `${(n / 1000).toFixed(1)} s`);

function Meta({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-label uppercase text-muted">{label}</dt>
      <dd className="mt-0.5 truncate font-mono text-sm tabular-nums">{children}</dd>
    </div>
  );
}

/** A video's page body: progress while active, the player and actions when done, the error when failed. */
export function VideoDetail({ video: v, onCancel, canceling, onDelete, onExpired, now, className }: VideoDetailProps) {
  const active = v.status === "queued" || v.status === "running";
  const src = sourceHref(v);
  const file = v.video;
  return (
    <div className={cn("grid gap-6 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]", className)} data-testid="video-detail" data-status={v.status}>
      <div className="min-w-0 space-y-4">
        {active && (
          <Card>
            <VideoProgress
              status={v.status}
              stage={v.stage}
              progress={v.progress}
              queuePosition={v.queuePosition}
              createdAt={v.createdAt}
              onCancel={onCancel}
              canceling={canceling}
              now={now}
            />
          </Card>
        )}
        {v.status === "succeeded" && file && (
          <VideoPlayer url={file.url} poster={file.posterUrl} width={file.width} height={file.height} label={v.prompt} onExpired={onExpired} />
        )}
        {v.status === "failed" && (
          <Alert tone="bad" title="This video failed" testId="video-error">
            <p>{v.error?.message ?? "The video failed."}</p>
            <p className="mt-1 font-mono text-caption" data-testid="video-error-code">
              {v.error?.code ?? "INTERNAL"}
            </p>
          </Alert>
        )}
        {v.status === "canceled" && (
          <Alert tone="neutral" title="Canceled" testId="video-canceled">
            This video was canceled before it started.
          </Alert>
        )}
        <div className="flex flex-wrap items-center gap-2">
          {!active && <StatusBadge status={v.status} config={GENERATION_STATUS} size="md" testId="video-status" />}
          {v.status === "succeeded" && file && (
            // A same-origin route that redirects to an attachment URL (the `download` attribute is ignored across origins).
            <a href={`/api/v1/videos/${v.id}/download`} className={buttonVariants({ variant: "primary", size: "md" })} data-testid="video-download">
              <Download aria-hidden />
              Download
            </a>
          )}
          {src && (
            <LinkButton href={src} variant="secondary" leadingIcon={ArrowLeft} testId="video-source">
              Source
            </LinkButton>
          )}
          {!active && onDelete && (
            <ConfirmDialog
              title="Delete this video?"
              description="The video and its poster are removed for good."
              confirmLabel="Delete"
              tone="danger"
              onConfirm={onDelete}
              testId="video-delete-confirm"
              trigger={
                <Button variant="danger" leadingIcon={Trash2} testId="video-delete">
                  Delete
                </Button>
              }
            />
          )}
        </div>
      </div>
      <Card className="h-fit">
        <CardHeader title="Details" />
        <p className="mt-3 break-words text-body" data-testid="video-prompt-text">
          {v.prompt}
        </p>
        <dl className="mt-4 grid grid-cols-2 gap-x-4 gap-y-3">
          <Meta label="Duration">{file?.durationMs != null ? fmtMs(file.durationMs) : `${v.durationS} s`}</Meta>
          <Meta label="Size">{file ? `${file.width}×${file.height}` : "-"}</Meta>
          <Meta label="File">{fmtBytes(file?.sizeBytes ?? null)}</Meta>
          <Meta label="FPS">{file?.fps ?? "-"}</Meta>
          <Meta label="Motion">{MOTION_LABEL[v.motion]}</Meta>
          <Meta label="Aspect">{ASPECT_LABEL[v.aspect]}</Meta>
          <Meta label="Engine">{v.engine ?? "-"}</Meta>
          <Meta label="Render time">{fmtMs(v.timings.runMs)}</Meta>
          <Meta label="Created">
            <time dateTime={v.createdAt}>{new Date(v.createdAt).toLocaleString()}</time>
          </Meta>
        </dl>
      </Card>
    </div>
  );
}

/** A small local load error (ds Alert + retry), so this page does not depend on the shared ErrorPanel. */
export function VideoLoadError({ message, onRetry }: { message: string; onRetry?: () => void }) {
  return (
    <Alert
      tone="bad"
      title="Could not load"
      testId="video-load-error"
      actions={
        onRetry ? (
          <Button size="sm" variant="secondary" onClick={onRetry}>
            Try again
          </Button>
        ) : undefined
      }
    >
      {message}
    </Alert>
  );
}
