"use client";
import { ArrowDown, ArrowUp, Clapperboard, ImagePlus, Plus, Trash2 } from "lucide-react";
import { useRef, useState, type FormEvent } from "react";
import { cn } from "@/components/ds/_internal/cn";
import { Alert } from "@/components/ds/alert/alert";
import { Button } from "@/components/ds/button/button";
import { Card } from "@/components/ds/card/card";
import { Field } from "@/components/ds/field/field";
import { IconButton } from "@/components/ds/icon-button/icon-button";
import { ImageFrame } from "@/components/ds/image-frame/image-frame";
import { SegmentedControl } from "@/components/ds/segmented-control/segmented-control";
import { Select } from "@/components/ds/select/select";
import { Textarea } from "@/components/ds/textarea/textarea";
import { STORY_MAX_SCENES, STORY_MIN_SCENES, STORY_MOTION_MAX, STORY_VOICEOVER_MAX, motionProblem, storyDurationS, voiceoverProblem } from "@/lib/story-schemas";
import { scriptLength } from "@/lib/talking-schemas";
import { STORY_ASPECT_OPTIONS } from "@/lib/ui-config/video-options";
import { VIDEO_CAMERAS, type VideoAspect, type VideoCamera } from "@/lib/video-schemas";
import { CAMERA_LABEL } from "@/lib/video-types";
import { DEFAULT_VOICE, type VoiceId } from "@/lib/voices";
import { StoryImagePicker, type StoryImageCandidates, type StoryImageChoice } from "./story-image-picker";
import { VoicePicker } from "./voice-picker";

/** What the form sends (the POST /api/v1/videos/story body; script and voice only with a voiceover). */
export type StoryValues = {
  scenes: { imageId: string; motion: string; camera: VideoCamera }[];
  aspect: VideoAspect;
  script?: string;
  voice?: VoiceId;
};

export type SceneDraft = { image: StoryImageChoice | null; motion: string; camera: VideoCamera };

export type StoryBuilderProps = {
  /** The picker's image list (hooks/use-story-images.ts). */
  images: StoryImageCandidates;
  /** The cameras the live engine can make (default: all). */
  cameras?: readonly VideoCamera[];
  defaults?: { scenes?: SceneDraft[]; script?: string; voice?: VoiceId; aspect?: VideoAspect };
  onSubmit: (values: StoryValues) => void | Promise<void>;
  /** The request is in flight: the button shows a spinner and ignores clicks. */
  busy?: boolean;
  /** A message from the API (problem detail), shown above the button. */
  error?: string | null;
  className?: string;
};

type Row = SceneDraft & { key: number };
const blank = (): SceneDraft => ({ image: null, motion: "", camera: "auto" });

/**
 * Build a story: 2-6 scenes (an image of a character, a motion line and a camera each) in order, with an optional
 * voiceover. Scenes can be moved up and down and removed (never below 2). Presentational: the page posts. Motion
 * lines and the script are checked with the API's own rules, so the form refuses what the API would 422.
 */
export function StoryBuilder({ images, cameras = VIDEO_CAMERAS, defaults, onSubmit, busy = false, error, className }: StoryBuilderProps) {
  // A stable React key per scene row (moving a scene keeps its inputs; an index key would swap them).
  const [scenes, setScenes] = useState<Row[]>(() => (defaults?.scenes?.length ? defaults.scenes : [blank(), blank()]).map((d, i) => ({ ...d, key: i })));
  const nextKey = useRef(STORY_MAX_SCENES); // above every initial key
  const [script, setScript] = useState(defaults?.script ?? "");
  const [voice, setVoice] = useState<VoiceId>(defaults?.voice ?? DEFAULT_VOICE);
  const [aspect, setAspect] = useState<VideoAspect>(defaults?.aspect ?? "source");
  const [touched, setTouched] = useState<Set<number>>(() => new Set());
  const [picking, setPicking] = useState<number | null>(null);
  const sending = useRef(false);

  const n = scenes.length;
  const scriptIssue = voiceoverProblem(script);
  const ready = n >= STORY_MIN_SCENES && n <= STORY_MAX_SCENES && scenes.every((s) => s.image && motionProblem(s.motion) === null) && scriptIssue === null;
  const cameraOptions = cameras.map((c) => ({ value: c, label: CAMERA_LABEL[c] }));

  const update = (key: number, patch: Partial<SceneDraft>) => setScenes((xs) => xs.map((s) => (s.key === key ? { ...s, ...patch } : s)));
  const move = (i: number, by: -1 | 1) =>
    setScenes((xs) => {
      const j = i + by;
      if (j < 0 || j >= xs.length) return xs;
      const out = [...xs];
      [out[i], out[j]] = [out[j], out[i]];
      return out;
    });

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!ready || busy || sending.current) return; // a double click sends once
    sending.current = true;
    try {
      await onSubmit({
        scenes: scenes.map((s) => ({ imageId: s.image!.imageId, motion: s.motion, camera: s.camera })),
        aspect,
        ...(script ? { script, voice } : {}),
      });
    } finally {
      sending.current = false;
    }
  };

  const pickingRow = picking === null ? undefined : scenes.find((s) => s.key === picking);
  const scriptLen = scriptLength(script);

  return (
    <form onSubmit={submit} className={cn("space-y-6", className)} data-testid="story-form" noValidate>
      <ol className="space-y-3" aria-label="Scenes">
        {scenes.map((s, i) => {
          const issue = motionProblem(s.motion);
          const showIssue = issue !== null && (touched.has(s.key) || s.motion.length > 0);
          const len = [...s.motion].length;
          return (
            <li key={s.key}>
              <Card padding="sm" className="flex flex-col gap-4 sm:flex-row" testId="story-scene" data-index={i}>
                <button
                  type="button"
                  onClick={() => {
                    images.onOpen?.();
                    setPicking(s.key);
                  }}
                  aria-label={s.image ? `Change the image for scene ${i + 1}` : `Choose an image for scene ${i + 1}`}
                  className="group block w-full shrink-0 rounded-xl focus-ring sm:w-32"
                  data-testid="story-scene-pick"
                >
                  {s.image ? (
                    <ImageFrame src={s.image.thumbnailUrl} alt="" state={s.image.thumbnailUrl ? "ready" : "empty"} aspect="square" radius="md" />
                  ) : (
                    <span className="grid aspect-square w-full place-items-center rounded-xl border border-dashed border-line-strong text-muted transition-colors duration-fast group-hover:text-fg">
                      <span className="flex flex-col items-center gap-1 text-caption">
                        <ImagePlus aria-hidden className="h-5 w-5" />
                        Choose image
                      </span>
                    </span>
                  )}
                </button>
                <div className="min-w-0 flex-1 space-y-3">
                  <div className="flex items-center justify-between gap-2">
                    <p className="text-label uppercase text-muted">Scene {i + 1}</p>
                    <div className="flex items-center gap-1">
                      <IconButton icon={ArrowUp} size="sm" label={`Move scene ${i + 1} up`} disabled={i === 0} onClick={() => move(i, -1)} testId="story-scene-up" />
                      <IconButton
                        icon={ArrowDown}
                        size="sm"
                        label={`Move scene ${i + 1} down`}
                        disabled={i === n - 1}
                        onClick={() => move(i, 1)}
                        testId="story-scene-down"
                      />
                      <IconButton
                        icon={Trash2}
                        size="sm"
                        label={`Remove scene ${i + 1}`}
                        disabled={n <= STORY_MIN_SCENES}
                        onClick={() => setScenes((xs) => xs.filter((x) => x.key !== s.key))}
                        testId="story-scene-remove"
                      />
                    </div>
                  </div>
                  <Field
                    label="Motion"
                    required
                    error={showIssue ? issue : undefined}
                    aside={
                      <span className={cn("text-caption tabular-nums", len > STORY_MOTION_MAX ? "text-bad" : "text-muted")} data-testid="story-scene-count">
                        {len} / {STORY_MOTION_MAX}
                      </span>
                    }
                  >
                    <Textarea
                      value={s.motion}
                      onChange={(e) => {
                        update(s.key, { motion: e.target.value });
                        setTouched((t) => new Set(t).add(s.key));
                      }}
                      onBlur={() => setTouched((t) => new Set(t).add(s.key))}
                      dir="auto"
                      rows={2}
                      placeholder="she turns and smiles at the camera"
                      testId="story-scene-motion"
                    />
                  </Field>
                  <Field label="Camera">
                    <Select
                      options={cameraOptions}
                      value={s.camera}
                      onChange={(e) => update(s.key, { camera: e.target.value as VideoCamera })}
                      size="sm"
                      testId="story-scene-camera"
                    />
                  </Field>
                </div>
              </Card>
            </li>
          );
        })}
      </ol>

      <Button
        type="button"
        variant="secondary"
        leadingIcon={Plus}
        disabled={n >= STORY_MAX_SCENES}
        onClick={() => {
          const key = nextKey.current++;
          setScenes((xs) => [...xs, { ...blank(), key }]);
        }}
        testId="story-add-scene"
      >
        Add scene
      </Button>

      <Card className="space-y-5">
        <Field
          label="Voiceover (optional)"
          hint="Read over the whole story in English. A longer one is cut where the video ends; a shorter one ends in silence."
          error={scriptIssue ?? undefined}
          aside={
            <span className={cn("text-caption tabular-nums", scriptLen > STORY_VOICEOVER_MAX ? "text-bad" : "text-muted")} data-testid="story-script-count">
              {scriptLen} / {STORY_VOICEOVER_MAX}
            </span>
          }
        >
          <Textarea value={script} onChange={(e) => setScript(e.target.value)} dir="auto" rows={3} testId="story-script" placeholder="Leave empty for no voiceover." />
        </Field>
        {script !== "" && <VoicePicker value={voice} onValueChange={setVoice} />}
        <Field label="Aspect">
          <SegmentedControl label="Aspect" options={STORY_ASPECT_OPTIONS} value={aspect} onValueChange={setAspect} testId="story-aspect" />
        </Field>
      </Card>

      <p className="text-sm text-muted" data-testid="story-estimate">
        {n} scenes · about {storyDurationS(n)} s. Counts as one video toward your limits.
      </p>
      {error && (
        <Alert tone="bad" testId="story-error">
          {error}
        </Alert>
      )}
      <Button type="submit" size="lg" leadingIcon={Clapperboard} disabled={!ready} loading={busy} testId="story-submit">
        Make story
      </Button>

      <StoryImagePicker
        open={pickingRow !== undefined}
        onOpenChange={(o) => {
          if (!o) setPicking(null);
        }}
        scene={pickingRow ? scenes.indexOf(pickingRow) + 1 : 1}
        items={images.items}
        loading={images.loading}
        error={images.error}
        onRetry={images.onRetry}
        hasMore={images.hasMore}
        loadingMore={images.loadingMore}
        onLoadMore={images.onLoadMore}
        value={pickingRow?.image ?? null}
        onPick={(c) => pickingRow && update(pickingRow.key, { image: c })}
      />
    </form>
  );
}
