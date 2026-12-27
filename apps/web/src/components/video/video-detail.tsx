"use client";
import { ArrowLeft, Clapperboard, Download, Mic, Trash2 } from "lucide-react";
import Link from "next/link";
import { cn } from "@/components/ds/_internal/cn";
import { Alert } from "@/components/ds/alert/alert";
import { Badge } from "@/components/ds/badge/badge";
import { Button, buttonVariants } from "@/components/ds/button/button";
import { Card } from "@/components/ds/card/card";
import { ConfirmDialog } from "@/components/ds/dialog/confirm-dialog";
import { ImageFrame } from "@/components/ds/image-frame/image-frame";
import { LinkButton } from "@/components/ds/link-button/link-button";
import { StatusBadge } from "@/components/ds/status-badge/status-badge";
import { ShareButton } from "@/components/share-button";
import { storySceneNow } from "@/lib/story-schemas";
import { GENERATION_STATUS } from "@/lib/ui-config/generation-status";
import { ASPECT_LABEL, CAMERA_LABEL, intensityWord, type Video, type VideoStoryScene } from "@/lib/video-types";
import { ScriptProgress } from "./script-progress";
import { StoryCoherencyCard } from "./story-coherency";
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

/** Where the clip's source image came from; null when it was deleted, and for a story video (its source is an
 * internal scene picture, not one of the user's images). */
export const sourceHref = (v: Pick<Video, "source" | "characterId"> & Partial<Pick<Video, "kind">>): string | null =>
  v.kind === "script"
    ? null
    : v.source.generationId
      ? `/generations/${v.source.generationId}`
      : v.source.kind === "character_photo" && v.characterId
        ? `/characters/${v.characterId}`
        : null;

/** Where the end frame came from (its generation, or the character's photos); null when it was deleted. */
export const endFrameHref = (v: Pick<Video, "endFrame" | "characterId">): string | null =>
  !v.endFrame
    ? null
    : v.endFrame.generationId
      ? `/generations/${v.endFrame.generationId}`
      : v.endFrame.photoId && v.characterId
        ? `/characters/${v.characterId}`
        : null;

const endFrameGone = (v: Pick<Video, "endFrame">) => !!v.endFrame && !v.endFrame.imageId && !v.endFrame.photoId;

const fmtBytes = (n: number | null) => (n == null ? "-" : n < 1024 * 1024 ? `${Math.round(n / 1024)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);
/** 260 → "4 min 20 s", 45 → "45 s". */
export const fmtMinutes = (s: number) => {
  const t = Math.max(0, Math.round(s));
  return t < 60 ? `${t} s` : `${Math.floor(t / 60)} min${t % 60 ? ` ${t % 60} s` : ""}`;
};
const fmtMs = (n: number | null) => (n == null ? "-" : n < 1000 ? `${n} ms` : `${(n / 1000).toFixed(1)} s`);

/**
 * A video's page body, in the generation detail's two-pane layout: the clip (or its source with a shimmer while it
 * is made) on the left; status, prompt, live progress or the error, the details and the actions on the right.
 */
export function VideoDetail({ video: v, onCancel, canceling, onDelete, onExpired, now, className }: VideoDetailProps) {
  const active = v.status === "queued" || v.status === "running";
  const src = sourceHref(v);
  const file = v.video;
  const ratio = file?.width && file.height ? { width: file.width, height: file.height } : undefined;
  const talk = v.kind === "talking" ? v.talking : null;
  const story = v.kind === "story" ? v.story : null;
  // A video made from a written story (kind "script"): its prompt is the whole story, its cast is in `script`.
  const script = v.kind === "script" ? v.script : null;
  const scripted = v.kind === "script";
  const lipTotal = script ? script.lipsync.synced + script.lipsync.plain + script.lipsync.none : 0;
  // A talking clip's accessible name is short; its script is the description (a 500-character name helps nobody).
  const label = talk ? "Talking video" : story || scripted ? "Story video" : v.prompt;
  const hasScript = !!talk || (!!story && v.prompt.length > 0);
  const transcriptId = `video-transcript-${v.id}`;
  const meta: [string, string][] = [
    ["Duration", file?.durationMs != null ? fmtMs(file.durationMs) : `${talk || story || scripted ? "~" : ""}${v.durationS} s`],
    ["Size", file?.width && file.height ? `${file.width}×${file.height}` : "-"],
    ["File", fmtBytes(file?.sizeBytes ?? null)],
    ["FPS", file?.fps != null ? String(file.fps) : "-"],
    ...(talk
      ? ([
          ["Voice", talk.voiceLabel],
          ["Audio length", fmtMs(talk.audioDurationMs)],
        ] as [string, string][])
      : story
        ? ([
            ["Scenes", String(story.scenes.length)],
            ["Voiceover", story.voiceLabel ?? "None"],
          ] as [string, string][])
        : scripted
          ? ([
              ["Scenes", script ? String(script.scenes) : "-"],
              ["Characters", script ? String(script.cast.length) : "-"],
              ["Narrator", script?.narrator?.voiceLabel ?? "None"],
              ["Lip-sync", script && lipTotal > 0 ? `${script.lipsync.synced} of ${lipTotal} scenes` : "-"],
            ] as [string, string][])
          : ([
            ["Camera", CAMERA_LABEL[v.camera]],
            ["Intensity", v.camera === "static" ? "-" : `${v.intensity} · ${intensityWord(v.intensity)}`],
            ["End frame", !v.endFrame ? "None" : endFrameGone(v) ? "Deleted" : v.endFrame.kind === "generation_image" ? "Generated image" : "Photo"],
          ] as [string, string][])),
    ["Aspect", ASPECT_LABEL[v.aspect]],
    ["Engine", v.engine ?? "-"],
    ...(talk ? ([["Voice engine", talk.ttsEngine ?? "-"]] as [string, string][]) : []),
    ...(story?.voice ? ([["Voice engine", story.ttsEngine ?? "-"]] as [string, string][]) : []),
    ["Render time", fmtMs(v.timings.runMs)],
    ["Created", new Date(v.createdAt).toLocaleString()],
  ];
  return (
    <div className={cn("grid gap-8 lg:grid-cols-[minmax(0,1fr)_24rem]", className)} data-testid="video-detail" data-status={v.status}>
      <div className="min-w-0">
        {v.status === "succeeded" && file ? (
          <VideoPlayer
            url={file.url}
            poster={file.posterUrl}
            width={file.width}
            height={file.height}
            label={label}
            describedBy={hasScript ? transcriptId : undefined}
            onExpired={onExpired}
            className="mx-auto w-full max-w-3xl"
          />
        ) : (
          <ImageFrame
            src={v.source.thumbnailUrl}
            alt={label}
            ratio={ratio}
            aspect="square"
            state={active ? "loading" : v.status === "failed" ? "error" : v.source.thumbnailUrl ? "ready" : "empty"}
            errorLabel="No video: it failed"
            className="mx-auto w-full max-w-3xl rounded-panel shadow-raised ring-1 ring-line"
            testId="video-stage"
          />
        )}
      </div>

      <aside aria-label="Video details" className="min-w-0 space-y-4">
        <Card className="space-y-4">
          <div className="flex flex-wrap items-center gap-1.5">
            {!active && <StatusBadge status={v.status} config={GENERATION_STATUS} size="md" testId="video-status" />}
            {v.characterName && v.characterId && (
              <Link href={`/characters/${v.characterId}`} className="min-w-0 max-w-full rounded-pill focus-ring">
                <Badge className="hover:text-fg">{v.characterName}</Badge>
              </Link>
            )}
            {talk ? (
              <>
                <Badge icon={Mic} testId="video-kind-badge">
                  Talking
                </Badge>
                <Badge>{v.durationS} s</Badge>
              </>
            ) : story ? (
              <>
                <Badge icon={Clapperboard} testId="video-kind-badge">
                  Story
                </Badge>
                <Badge>
                  {story.scenes.length} scenes · {v.durationS} s
                </Badge>
              </>
            ) : scripted ? (
              <>
                <Badge icon={Clapperboard} testId="video-kind-badge">
                  Story
                </Badge>
                <Badge testId="video-script-length">
                  {script ? `${script.scenes} scenes · ` : ""}
                  {fmtMinutes(v.durationS)}
                </Badge>
              </>
            ) : (
              <Badge testId="video-camera">
                {v.durationS} s · {CAMERA_LABEL[v.camera]}
              </Badge>
            )}
          </div>
          {scripted ? (
            <div>
              <h2 className="mb-1 text-label uppercase text-muted">Story</h2>
              {/* The whole story (up to 30,000 characters) scrolls in its own box; focusable so keyboards can scroll it. */}
              <div
                role="region"
                aria-label="Story text"
                tabIndex={0}
                dir="auto"
                className="max-h-72 overflow-y-auto whitespace-pre-wrap break-words rounded-xl bg-surface-2 p-3 font-mono text-sm leading-relaxed text-fg wrap-anywhere focus-ring"
                data-testid="video-script-text"
              >
                {v.prompt}
              </div>
            </div>
          ) : story && !hasScript ? (
            <p className="text-sm text-muted" data-testid="video-story-no-voiceover">
              No voiceover.
            </p>
          ) : hasScript ? (
            <div>
              <h2 className="mb-1 text-label uppercase text-muted">{story ? "Voiceover" : "Script"}</h2>
              <p
                id={transcriptId}
                dir="auto"
                className="whitespace-pre-wrap break-words text-base leading-relaxed text-fg wrap-anywhere"
                data-testid="video-transcript"
              >
                {v.prompt}
              </p>
            </div>
          ) : (
            <p className="text-base leading-relaxed text-fg wrap-anywhere" data-testid="video-prompt-text">
              {v.prompt}
            </p>
          )}
          {active && (
            <VideoProgress
              kind={v.kind}
              sceneCount={story?.scenes.length}
              scenesDone={story?.coherency?.scenes.length ?? null}
              status={v.status}
              stage={v.stage}
              progress={v.progress}
              queuePosition={v.queuePosition}
              createdAt={v.createdAt}
              onCancel={onCancel}
              canceling={canceling}
              now={now}
            />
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
        </Card>

        {scripted && (
          <ScriptProgress
            active={active}
            pictures={script?.pictures ?? null}
            voices={script?.voices ?? null}
            scenes={script?.scenesDone ?? null}
            cast={(script?.cast ?? []).map((m) => ({ name: m.name, voiceLabel: m.voiceLabel, thumbnailUrl: m.thumbnailUrl, characterId: m.characterId }))}
            narrator={script?.narrator?.voiceLabel ?? null}
            cut={script?.cut ?? null}
            score={script?.score ?? null}
            weak={script?.weak ?? 0}
            lipsync={script && lipTotal > 0 ? { synced: script.lipsync.synced, total: lipTotal } : null}
          />
        )}
        {story?.coherency && <StoryCoherencyCard coherency={story.coherency} />}
        {story && <StoryScenesCard video={v} scenes={story.scenes} done={story.coherency?.scenes.length ?? null} />}
        {v.endFrame && <EndFrameCard video={v} />}

        <Card>
          <h2 className="mb-3 text-label uppercase text-muted">Details</h2>
          <dl className="grid grid-cols-2 gap-x-4 gap-y-3">
            {meta.map(([k, val]) => (
              <div key={k} className={cn("min-w-0", k === "Created" && "col-span-2")}>
                <dt className="text-caption text-muted">{k}</dt>
                <dd className="truncate font-mono text-sm text-fg" title={val}>
                  {val}
                </dd>
              </div>
            ))}
          </dl>
        </Card>

        <div className="flex flex-wrap items-center gap-2">
          {v.status === "succeeded" && file && (
            // A same-origin route that redirects to an attachment URL (the `download` attribute is ignored across origins).
            <a href={`/api/v1/videos/${v.id}/download`} className={buttonVariants({ variant: "primary", size: "sm" })} data-testid="video-download">
              <Download aria-hidden />
              Download
            </a>
          )}
          {v.status === "succeeded" && file && <ShareButton kind="video" id={v.id} shareUrl={v.shareUrl} />}
          {src && (
            <LinkButton href={src} variant="secondary" size="sm" leadingIcon={ArrowLeft} testId="video-source">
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
                <Button variant="danger" size="sm" leadingIcon={Trash2} className="ml-auto" testId="video-delete">
                  Delete
                </Button>
              }
            />
          )}
        </div>
      </aside>
    </div>
  );
}

/** A story's scenes in order: thumbnail (linking to its generation), motion line and camera. */
function StoryScenesCard({ video: v, scenes, done }: { video: Video; scenes: VideoStoryScene[]; done: number | null }) {
  const current = v.status === "running" ? storySceneNow(v.progress, scenes.length, done) : null;
  return (
    <Card padding="sm" testId="video-story-scenes">
      <h2 className="mb-3 text-label uppercase text-muted">Scenes</h2>
      <ol className="space-y-3">
        {scenes.map((sc, i) => {
          const gone = !sc.imageId;
          const frame = (
            <ImageFrame
              src={sc.thumbnailUrl}
              alt={gone ? "" : `Scene ${i + 1}`}
              state={gone || !sc.thumbnailUrl ? "empty" : "ready"}
              aspect="square"
              radius="md"
              className="w-16 shrink-0"
            />
          );
          return (
            <li
              key={i}
              className={cn("flex items-center gap-3 rounded-xl", current === i + 1 && "ring-2 ring-accent")}
              data-testid="video-story-scene"
              data-state={gone ? "deleted" : "ready"}
              aria-current={current === i + 1 ? "step" : undefined}
            >
              {sc.generationId ? (
                <Link href={`/generations/${sc.generationId}`} className="rounded-xl focus-ring" aria-label={`Open scene ${i + 1}'s image`}>
                  {frame}
                </Link>
              ) : (
                frame
              )}
              <div className="min-w-0">
                <p className="text-caption text-muted">
                  Scene {i + 1} · {CAMERA_LABEL[sc.camera]}
                  {sc.place && (i === 0 || scenes[i - 1].seq !== sc.seq) ? ` · ${sc.place}` : ""}
                </p>
                <p className="text-sm text-fg wrap-anywhere" dir="auto">
                  {gone ? "Image deleted" : sc.motion}
                </p>
              </div>
            </li>
          );
        })}
      </ol>
    </Card>
  );
}

/** The image the clip ends on (V3): a small frame linking to where it came from, or "End frame deleted". */
function EndFrameCard({ video: v }: { video: Video }) {
  const gone = endFrameGone(v);
  const href = endFrameHref(v);
  const frame = (
    <ImageFrame
      src={v.endFrame?.thumbnailUrl}
      alt={gone ? "" : "End frame"}
      state={gone || !v.endFrame?.thumbnailUrl ? "empty" : "ready"}
      aspect="square"
      radius="md"
      className="w-20 shrink-0"
    />
  );
  return (
    <Card padding="sm" className="flex items-center gap-3" testId="video-end-frame" data-state={gone ? "deleted" : "ready"}>
      {href ? (
        <Link href={href} className="rounded-xl focus-ring" aria-label="Open the end frame's source">
          {frame}
        </Link>
      ) : (
        frame
      )}
      <div className="min-w-0">
        <p className="text-label uppercase text-muted">End frame</p>
        <p className="text-sm text-fg">{gone ? "End frame deleted" : "The clip blends into this image."}</p>
      </div>
    </Card>
  );
}
