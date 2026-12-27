import { Clapperboard, Link2, Mic, Play } from "lucide-react";
import Link from "next/link";
import type { CSSProperties } from "react";
import { cn } from "@/components/ds/_internal/cn";
import { Badge } from "@/components/ds/badge/badge";
import { ImageFrame } from "@/components/ds/image-frame/image-frame";
import { StatusBadge } from "@/components/ds/status-badge/status-badge";
import { GENERATION_STATUS } from "@/lib/ui-config/generation-status";
import type { Video } from "@/lib/video-types";

export type VideoTileProps = {
  video: Pick<Video, "id" | "status" | "prompt" | "durationS" | "video" | "source" | "createdAt"> & Partial<Pick<Video, "characterName" | "kind" | "story" | "shareUrl">>;
  href?: string;
  className?: string;
  style?: CSSProperties;
};

const glass = "border-line-strong bg-bg/70 text-fg backdrop-blur-md";

/** A tile caption: one line of at most `n` code points (a story video's prompt is the whole story, up to 30,000). */
export function tileCaption(text: string, n = 120): string {
  const flat = text.replace(/\s+/g, " ").trim();
  const cps = [...flat];
  return cps.length > n ? `${cps.slice(0, n).join("")}…` : flat;
}

/**
 * One video in a grid (the gallery tile's look): the 256 px poster thumbnail only (never the mp4: egress), a play
 * icon, the duration, and the status while it is not done. The link's name is its visible text.
 */
export function VideoTile({ video: v, href = `/videos/${v.id}`, className, style }: VideoTileProps) {
  const active = v.status === "queued" || v.status === "running";
  const done = v.status === "succeeded" && !!v.video;
  const src = done ? v.video!.thumbnailUrl : v.source.thumbnailUrl;
  const state = active ? "loading" : v.status === "failed" ? "error" : src ? "ready" : "empty";
  const talking = v.kind === "talking";
  const story = v.kind === "story";
  // A video made from a written story: no character of its own (the cast is in the story).
  const script = v.kind === "script";
  // A story without a voiceover has no prompt: its first scene's motion line stands in. A written story is cut to one line.
  const caption = script ? tileCaption(v.prompt) || "Story" : v.prompt || (story ? (v.story?.scenes[0]?.motion ?? "Story") : v.prompt);
  // A talking video's length is an estimate until it is made (the worker records the real one).
  const length = talking && !done ? `~${v.durationS}s` : `${v.durationS}s`;
  return (
    <li className={cn("min-w-0", className)} style={style} data-testid="video-item" data-status={v.status} data-video-id={v.id}>
      <Link href={href} className="group block rounded-card focus-ring">
        <ImageFrame
          src={src}
          alt=""
          state={state}
          errorLabel="Video failed"
          aspect="square"
          imgProps={{ loading: "lazy" }}
          className="ring-1 ring-line transition-[box-shadow,transform] duration-base ease-standard group-hover:-translate-y-0.5 group-hover:shadow-raised group-hover:ring-line-control"
          slotProps={{ img: { className: "transition-transform duration-slow ease-standard group-hover:scale-105" } }}
          topLeft={
            !done ? (
              // The same glass as the duration badge: the tone's muted text over a thumbnail failed axe color-contrast.
              <StatusBadge status={v.status} config={GENERATION_STATUS} className={glass} />
            ) : talking ? (
              <Badge className={glass} icon={Mic} aria-hidden testId="video-talking-badge">
                Talking
              </Badge>
            ) : story || script ? (
              <Badge className={glass} icon={Clapperboard} aria-hidden testId="video-story-badge">
                Story
              </Badge>
            ) : undefined
          }
          topRight={
            done ? (
              <span className="grid h-7 w-7 place-items-center rounded-full bg-black/60 text-white">
                <Play aria-hidden className="h-3.5 w-3.5 translate-x-px" data-testid="video-play-icon" />
              </span>
            ) : undefined
          }
          bottomLeft={v.shareUrl ? <Badge className={glass} icon={Link2} testId="shared-chip">Shared</Badge> : undefined}
          bottomRight={
            <Badge className={`${glass} font-mono tabular-nums`} testId="video-duration">
              {length}
            </Badge>
          }
        />
        <div className="mt-2 min-w-0 px-0.5">
          <p className="truncate text-sm text-fg" title={caption} dir="auto" data-testid="video-prompt">
            {talking && <span className="sr-only">Talking video: </span>}
            {(story || script) && <span className="sr-only">Story: </span>}
            {caption}
          </p>
          <p className="truncate text-caption text-muted">
            {script ? "Story video" : (v.characterName ?? "Video")} · {new Date(v.createdAt).toLocaleDateString(undefined, { month: "short", day: "numeric" })}
          </p>
        </div>
      </Link>
    </li>
  );
}
