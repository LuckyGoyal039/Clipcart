import { Play } from "lucide-react";
import Link from "next/link";
import { cn } from "@/components/ds/_internal/cn";
import { Badge } from "@/components/ds/badge/badge";
import { ImageFrame } from "@/components/ds/image-frame/image-frame";
import { StatusBadge } from "@/components/ds/status-badge/status-badge";
import { GENERATION_STATUS } from "@/lib/ui-config/generation-status";
import type { Video } from "@/lib/video-types";

export type VideoTileProps = {
  video: Pick<Video, "id" | "status" | "prompt" | "durationS" | "video" | "source">;
  href?: string;
  className?: string;
};

/**
 * One video in a grid: the 256 px poster thumbnail only (never the mp4: egress), a play icon, the duration, and
 * the status while it is not done. The link's name is its visible text: status (when not done), duration, prompt.
 */
export function VideoTile({ video: v, href = `/videos/${v.id}`, className }: VideoTileProps) {
  const active = v.status === "queued" || v.status === "running";
  const done = v.status === "succeeded" && !!v.video;
  const src = done ? v.video!.thumbnailUrl : v.source.thumbnailUrl;
  const state = active ? "loading" : v.status === "failed" ? "error" : src ? "ready" : "empty";
  return (
    <li className={cn("min-w-0", className)} data-testid="video-item" data-status={v.status} data-video-id={v.id}>
      <Link href={href} className="group block rounded-2xl focus-ring">
        <ImageFrame
          src={src}
          alt=""
          state={state}
          errorLabel="Video failed"
          loading="lazy"
          aspect="square"
          className="transition-transform duration-fast group-hover:scale-[1.01]"
          topLeft={!done ? <StatusBadge status={v.status} config={GENERATION_STATUS} /> : undefined}
          topRight={
            done ? (
              <span className="grid h-7 w-7 place-items-center rounded-full bg-black/60 text-white">
                <Play aria-hidden className="h-3.5 w-3.5 translate-x-px" data-testid="video-play-icon" />
              </span>
            ) : undefined
          }
          bottomRight={
            <Badge tone="neutral" testId="video-duration">
              {v.durationS}s
            </Badge>
          }
        />
        <p className="mt-2 truncate text-caption text-muted" title={v.prompt} data-testid="video-prompt">
          {v.prompt}
        </p>
      </Link>
    </li>
  );
}
