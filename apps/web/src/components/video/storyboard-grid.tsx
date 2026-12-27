"use client";
import { ArrowLeft, Clapperboard, ImagePlus, RefreshCw, Trash2 } from "lucide-react";
import { useState } from "react";
import { cn } from "@/components/ds/_internal/cn";
import { Alert } from "@/components/ds/alert/alert";
import { Badge } from "@/components/ds/badge/badge";
import { Button } from "@/components/ds/button/button";
import { Card } from "@/components/ds/card/card";
import { Field } from "@/components/ds/field/field";
import { IconButton } from "@/components/ds/icon-button/icon-button";
import { ImageFrame } from "@/components/ds/image-frame/image-frame";
import { Select } from "@/components/ds/select/select";
import { Textarea } from "@/components/ds/textarea/textarea";
import { useApi } from "@/hooks/use-api";
import type { StoryCard } from "@/hooks/use-storyboard";
import type { Generation } from "@/lib/api-types";
import { STORY_MAX_SCENES, STORY_MIN_SCENES, STORY_MOTION_MAX, motionProblem, storyDurationS, type StoryJoin } from "@/lib/story-schemas";
import { VIDEO_CAMERAS, type VideoCamera } from "@/lib/video-schemas";
import { CAMERA_LABEL } from "@/lib/video-types";
import { SeamPicker } from "./seam-picker";
import { StoryImagePicker, type StoryImageCandidates } from "./story-image-picker";
import { SpeechWarning } from "./storyboard-writer";

const isActive = (g: Pick<Generation, "status">) => g.status === "queued" || g.status === "running";

/** The image a card uses: its own pick, else its first candidate's first image once that keyframe is done. */
export function effectivePick(card: StoryCard, known: ReadonlyMap<string, Generation>): StoryCard["pick"] {
  if (card.pick) return card.pick;
  const first = card.generationIds[0] ? known.get(card.generationIds[0]) : undefined;
  const im = first?.status === "succeeded" ? first.images[0] : undefined;
  return first && im ? { generationId: first.id, imageId: im.id } : null;
}

/** One keyframe generation: the one already loaded (the storyboard list), else its own GET, polled while it runs. */
function useKeyframe(id: string | undefined, known: ReadonlyMap<string, Generation>): Generation | undefined {
  const have = id ? known.get(id) : undefined;
  const q = useApi<Generation>(id && !have ? `/api/v1/generations/${id}` : null, {
    refetchInterval: (query) => (query.state.data && isActive(query.state.data) ? 3000 : false),
    keepPrevious: false,
  });
  return have ?? q.data;
}

function KeyframeFrame({ card, known, scene }: { card: StoryCard; known: ReadonlyMap<string, Generation>; scene: number }) {
  const pick = effectivePick(card, known);
  const id = pick?.generationId ?? card.generationIds[0];
  const g = useKeyframe(id, known);
  const im = g?.images.find((x) => x.id === pick?.imageId) ?? (pick ? undefined : g?.images[0]);
  const state = !id ? "empty" : !g || isActive(g) ? "loading" : g.status === "succeeded" && im ? "ready" : "error";
  return (
    <ImageFrame
      src={state === "ready" ? im?.thumbnailUrl : null}
      alt={state === "ready" ? `Keyframe of scene ${scene}` : ""}
      state={state}
      errorLabel="This keyframe failed: re-roll it"
      aspect="landscape"
      radius="md"
      reveal
      testId="story-card-frame"
      data-state={state}
    />
  );
}

/** A candidate keyframe's images as small pick buttons (a queued or failed one shows its state). */
function CandidateThumbs({ id, known, picked, onPick, scene }: { id: string; known: ReadonlyMap<string, Generation>; picked: string | null; onPick: (generationId: string, imageId: string) => void; scene: number }) {
  const g = useKeyframe(id, known);
  if (!g || isActive(g) || g.status !== "succeeded") {
    const state = !g || isActive(g) ? "loading" : "error";
    return (
      <li>
        <ImageFrame src={null} alt="" state={state} aspect="square" radius="md" className="w-14" testId="story-candidate" data-state={state} />
      </li>
    );
  }
  return (
    <>
      {g.images.map((im) => {
        const on = im.id === picked;
        return (
          <li key={im.id}>
            <button
              type="button"
              aria-pressed={on}
              aria-label={`Use this keyframe for scene ${scene}`}
              onClick={() => onPick(g.id, im.id)}
              className={cn("block w-14 rounded-xl p-0.5 ring-2 ring-transparent transition-shadow duration-fast hover:ring-line-control focus-ring", on && "ring-accent")}
              data-testid="story-candidate"
              data-state="ready"
              data-id={im.id}
            >
              <ImageFrame src={im.thumbnailUrl} alt="" aspect="square" radius="md" loading="lazy" />
            </button>
          </li>
        );
      })}
    </>
  );
}

export type StoryboardGridProps = {
  cards: StoryCard[];
  /** Keyframes already loaded (the storyboard pack's list), by generation id. Others are fetched one by one. */
  known: ReadonlyMap<string, Generation>;
  /** The cameras the live engine can make (default: all). */
  cameras?: readonly VideoCamera[];
  /** The live engine can end a clip on an image (the Continue join needs it). */
  endFrame?: boolean;
  /** The library picker's list (hooks/use-story-images.ts). */
  images: StoryImageCandidates;
  onCardChange: (key: string, patch: Partial<StoryCard>) => void;
  /** Make one more keyframe for this card (the page posts a generation and appends it to the card). */
  onReroll: (key: string) => void;
  /** Re-roll needs a character (the "existing images" path may have none). */
  canReroll?: boolean;
  /** The card key whose re-roll is in flight. */
  rerolling?: string | null;
  onRemove: (key: string) => void;
  /** The voiceover (edited on the Write step): for the summary and the too-long warning. */
  script: string;
  voiceLabel?: string | null;
  onBack: () => void;
  onSubmit: () => void;
  busy?: boolean;
  error?: string | null;
  className?: string;
};

/**
 * Step 2 of /story (Storyboard + Make): one card per scene, grouped by sequence. A card shows its keyframe (pick
 * among its candidates, re-roll for a new one, or use one of your images), the motion line (defaults to the scene
 * line) and the camera. Between cards a seam picker sets the join (defaults: cut inside a sequence, dissolve between
 * sequences; Continue only inside one). Below: the estimate, the voiceover check and Make video.
 */
export function StoryboardGrid({
  cards,
  known,
  cameras = VIDEO_CAMERAS,
  endFrame = true,
  images,
  onCardChange,
  onReroll,
  canReroll = true,
  rerolling,
  onRemove,
  script,
  voiceLabel,
  onBack,
  onSubmit,
  busy = false,
  error,
  className,
}: StoryboardGridProps) {
  const [picking, setPicking] = useState<string | null>(null);
  const n = cards.length;
  const picks = cards.map((c) => effectivePick(c, known));
  const missing = picks.filter((p) => p === null).length;
  const badMotion = cards.filter((c) => motionProblem(c.motion) !== null).length;
  const sequences = new Set(cards.map((c) => c.seq)).size;
  const joins = cards.slice(1).reduce<Record<StoryJoin, number>>((acc, c) => ({ ...acc, [c.join]: acc[c.join] + 1 }), { cut: 0, dissolve: 0, continue: 0 });
  const ready = n >= STORY_MIN_SCENES && n <= STORY_MAX_SCENES && missing === 0 && badMotion === 0 && !busy;
  const cameraOptions = cameras.map((c) => ({ value: c, label: CAMERA_LABEL[c] }));
  const pickingCard = picking === null ? undefined : cards.find((c) => c.key === picking);

  return (
    <div className={cn("space-y-6", className)} data-testid="storyboard">
      <ol className="space-y-3" aria-label="Storyboard">
        {cards.map((c, i) => {
          const prev = cards[i - 1];
          const newSeq = i === 0 || prev.seq !== c.seq;
          const issue = motionProblem(c.motion);
          const pick = picks[i];
          return (
            <li key={c.key} className="space-y-3">
              {i > 0 && (
                <SeamPicker
                  scene={i + 1}
                  value={c.join}
                  onValueChange={(join) => onCardChange(c.key, { join })}
                  sameSequence={!newSeq}
                  endFrame={endFrame}
                />
              )}
              {newSeq && (
                <h3 className="pt-2 text-label uppercase text-muted" data-testid="story-sequence">
                  Sequence {new Set(cards.slice(0, i + 1).map((x) => x.seq)).size}
                  {c.place ? ` · ${c.place}` : ""}
                </h3>
              )}
              <Card padding="sm" className="flex flex-col gap-4 md:flex-row" testId="story-card" data-index={i} data-ready={pick ? "true" : "false"}>
                <div className="w-full shrink-0 space-y-2 md:w-56">
                  <KeyframeFrame card={c} known={known} scene={i + 1} />
                  {c.generationIds.length > 0 && (
                    <ul className="flex flex-wrap gap-1.5" aria-label={`Keyframes for scene ${i + 1}`}>
                      {c.generationIds.map((id) => (
                        <CandidateThumbs
                          key={id}
                          id={id}
                          known={known}
                          picked={pick?.imageId ?? null}
                          onPick={(generationId, imageId) => onCardChange(c.key, { pick: { generationId, imageId } })}
                          scene={i + 1}
                        />
                      ))}
                    </ul>
                  )}
                  <div className="flex flex-wrap gap-1.5">
                    <Button
                      variant="secondary"
                      size="sm"
                      leadingIcon={RefreshCw}
                      loading={rerolling === c.key}
                      disabled={!canReroll || !!rerolling}
                      onClick={() => onReroll(c.key)}
                      testId="story-card-reroll"
                    >
                      Re-roll
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      leadingIcon={ImagePlus}
                      onClick={() => {
                        images.onOpen?.();
                        setPicking(c.key);
                      }}
                      testId="story-card-pick"
                    >
                      Use my image
                    </Button>
                  </div>
                </div>
                <div className="min-w-0 flex-1 space-y-3">
                  <div className="flex items-center justify-between gap-2">
                    <p className="text-label uppercase text-muted">Scene {i + 1}</p>
                    <IconButton
                      icon={Trash2}
                      size="sm"
                      label={`Remove scene ${i + 1}`}
                      disabled={n <= STORY_MIN_SCENES}
                      onClick={() => onRemove(c.key)}
                      testId="story-card-remove"
                    />
                  </div>
                  <Field
                    label="Motion"
                    required
                    error={issue ?? undefined}
                    aside={
                      <span className={cn("text-caption tabular-nums", [...c.motion].length > STORY_MOTION_MAX ? "text-bad" : "text-muted")}>
                        {[...c.motion].length} / {STORY_MOTION_MAX}
                      </span>
                    }
                  >
                    <Textarea value={c.motion} onChange={(e) => onCardChange(c.key, { motion: e.target.value })} dir="auto" rows={2} testId="story-card-motion" />
                  </Field>
                  <Field label="Camera">
                    <Select
                      options={cameraOptions}
                      value={c.camera}
                      onChange={(e) => onCardChange(c.key, { camera: e.target.value as VideoCamera })}
                      size="sm"
                      testId="story-card-camera"
                    />
                  </Field>
                </div>
              </Card>
            </li>
          );
        })}
      </ol>

      <Card className="space-y-4">
        <div className="flex flex-wrap items-center gap-1.5" data-testid="story-estimate">
          <Badge>
            {n} scenes · {sequences} sequence{sequences === 1 ? "" : "s"}
          </Badge>
          <Badge>about {storyDurationS(n)} s</Badge>
          <Badge>
            {joins.cut} cut{joins.cut === 1 ? "" : "s"} · {joins.dissolve} dissolve{joins.dissolve === 1 ? "" : "s"} · {joins.continue} continue
            {joins.continue === 1 ? "" : "s"}
          </Badge>
          <Badge>takes about {n} min</Badge>
        </div>
        <p className="text-sm text-muted" data-testid="story-voiceover-summary">
          {script ? `Voiceover: ${voiceLabel ?? "a voice"}, ${[...script].length} characters.` : "No voiceover."} Edit it on the Write step. Counts as one video toward your limits.
        </p>
        <SpeechWarning script={script} scenes={n} />
        {missing > 0 && (
          <p className="text-caption text-warn" data-testid="story-missing">
            {missing} scene{missing === 1 ? " still needs" : "s still need"} a keyframe.
          </p>
        )}
        {error && (
          <Alert tone="bad" testId="story-error">
            {error}
          </Alert>
        )}
        <div className="flex flex-wrap items-center gap-3">
          <Button variant="secondary" leadingIcon={ArrowLeft} onClick={onBack} testId="story-back">
            Back to Write
          </Button>
          <Button size="lg" leadingIcon={Clapperboard} disabled={!ready} loading={busy} onClick={onSubmit} testId="story-submit">
            Make video
          </Button>
        </div>
      </Card>

      <StoryImagePicker
        open={pickingCard !== undefined}
        onOpenChange={(o) => {
          if (!o) setPicking(null);
        }}
        scene={pickingCard ? cards.indexOf(pickingCard) + 1 : 1}
        items={images.items}
        loading={images.loading}
        error={images.error}
        onRetry={images.onRetry}
        hasMore={images.hasMore}
        loadingMore={images.loadingMore}
        onLoadMore={images.onLoadMore}
        value={null}
        onPick={(ch) =>
          pickingCard &&
          onCardChange(pickingCard.key, {
            generationIds: pickingCard.generationIds.includes(ch.generationId) ? pickingCard.generationIds : [...pickingCard.generationIds, ch.generationId],
            pick: { generationId: ch.generationId, imageId: ch.imageId },
          })
        }
      />
    </div>
  );
}
