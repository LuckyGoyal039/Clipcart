"use client";
import { AlertTriangle, ArrowRight, Images, LayoutGrid } from "lucide-react";
import { cn } from "@/components/ds/_internal/cn";
import { Alert } from "@/components/ds/alert/alert";
import { Avatar } from "@/components/ds/avatar/avatar";
import { Button } from "@/components/ds/button/button";
import { Card } from "@/components/ds/card/card";
import { Field } from "@/components/ds/field/field";
import { Input } from "@/components/ds/input/input";
import { SegmentedControl } from "@/components/ds/segmented-control/segmented-control";
import { Textarea } from "@/components/ds/textarea/textarea";
import type { StoryAspect } from "@/hooks/use-storyboard";
import { STORY_LOOK_MAX, STORY_VOICEOVER_MAX, speechSeconds, storyDurationS, voiceoverProblem } from "@/lib/story-schemas";
import { parseStoryText } from "@/lib/story-script";
import { scriptLength } from "@/lib/talking-schemas";
import type { VoiceId } from "@/lib/voices";
import { VoicePicker } from "./voice-picker";

export const STORY_PLACEHOLDER = [
  "@ a small kitchen, morning",
  "She pours coffee and smiles at the window",
  "She reads a letter and looks surprised",
  "",
  "@ a rainy street at night",
  "She walks fast under a red umbrella",
  "She stops and looks back over her shoulder",
].join("\n");

const ASPECT_OPTIONS: { value: StoryAspect; label: string; testId: string }[] = [
  { value: "landscape", label: "Landscape 16:9", testId: "story-aspect-landscape" },
  { value: "portrait", label: "Portrait 9:16", testId: "story-aspect-portrait" },
  { value: "square", label: "Square", testId: "story-aspect-square" },
];

export type StoryWriterValues = {
  characterId: string | null;
  text: string;
  style: string;
  outfit: string;
  aspect: StoryAspect;
  script: string;
  voice: VoiceId;
};

export type StoryWriterCharacter = { id: string; name: string; coverPhotoUrl: string | null };

export type StoryboardWriterProps = {
  characters: StoryWriterCharacter[];
  values: StoryWriterValues;
  onChange: (patch: Partial<StoryWriterValues>) => void;
  /** Makes one keyframe per scene line (POST /api/v1/packs/storyboard), then shows the storyboard. */
  onMakeStoryboard: () => void;
  /** The storyboard with empty cards: each scene takes one of the user's existing images. */
  onUseExisting: () => void;
  /** This draft already has a storyboard: go back to it without making a new one. */
  onBackToBoard?: () => void;
  /** Why keyframes cannot be made right now (character not ready, daily images, budget); null = fine. */
  blocked?: string | null;
  busy?: boolean;
  error?: string | null;
  className?: string;
};

/** "The voiceover is longer than the story" (the end would be cut), or nothing. */
export function SpeechWarning({ script, scenes }: { script: string; scenes: number }) {
  if (!script.trim() || scenes < 1) return null;
  const speech = speechSeconds(script);
  const video = storyDurationS(scenes);
  if (speech <= video) return null;
  return (
    <Alert tone="warn" title="The voiceover is longer than the story" testId="story-speech-warning">
      It takes about {speech} s to read, but {scenes} scenes make about {video} s of video, so the end would be cut. Add scenes or
      shorten the voiceover.
    </Alert>
  );
}

/**
 * Step 1 of /story (Write): who is in it, the story as text (one line per scene, a blank line starts a new sequence, a
 * first line starting with "@" is that sequence's place), the look (style and outfit, added to every scene), the
 * aspect and an optional voiceover. The text is parsed live with the same rules the page sends.
 */
export function StoryboardWriter({ characters, values: v, onChange, onMakeStoryboard, onUseExisting, onBackToBoard, blocked, busy = false, error, className }: StoryboardWriterProps) {
  const parsed = parseStoryText(v.text);
  const scenes = parsed.sequences.reduce((n, s) => n + s.lines.length, 0);
  const lineProblems = parsed.problems.filter((p) => p.line > 0);
  const storyProblem = v.text.trim() === "" ? null : (parsed.problems.find((p) => p.line === 0)?.message ?? null);
  const scriptIssue = voiceoverProblem(v.script);
  const scriptLen = scriptLength(v.script);
  const textOk = parsed.problems.length === 0;
  const canBoard = textOk && scriptIssue === null && !!v.characterId && !blocked && !busy;
  const canExisting = textOk && scriptIssue === null && !busy;

  return (
    <div className={cn("space-y-6", className)} data-testid="story-writer">
      <Card className="space-y-5">
        <div className="space-y-2">
          <p aria-hidden className="text-label uppercase text-muted">
            Who&apos;s in it?
          </p>
          <SegmentedControl
            label="Who's in it?"
            options={characters.map((c) => ({
              value: c.id,
              label: (
                <>
                  <Avatar name={c.name} src={c.coverPhotoUrl} size="xs" decorative />
                  <span className="max-w-40 truncate">{c.name}</span>
                </>
              ),
              testId: "story-character",
            }))}
            value={v.characterId ?? undefined}
            onValueChange={(id) => onChange({ characterId: id })}
            shape="pill"
            size="md"
            slotProps={{ item: { className: "py-1 pl-1 pr-3" } }}
            testId="story-character-picker"
          />
        </div>

        <Field
          label="Your story"
          hint="One line per scene (about 5 seconds each). A blank line starts a new sequence; start a sequence with “@ place” to set where it happens."
          aside={
            <span className="text-caption tabular-nums text-muted" data-testid="story-text-summary">
              {parsed.sequences.length} sequence{parsed.sequences.length === 1 ? "" : "s"} · {scenes} scene{scenes === 1 ? "" : "s"} · about{" "}
              {storyDurationS(Math.max(scenes, 1))} s
            </span>
          }
          error={storyProblem ?? undefined}
        >
          <Textarea
            value={v.text}
            onChange={(e) => onChange({ text: e.target.value })}
            dir="auto"
            rows={12}
            resize="vertical"
            placeholder={STORY_PLACEHOLDER}
            className="font-mono text-sm"
            testId="story-text"
          />
        </Field>
        {lineProblems.length > 0 && (
          <ul className="space-y-1 text-caption text-bad" data-testid="story-text-problems">
            {lineProblems.map((p) => (
              <li key={`${p.line}-${p.message}`} className="flex items-start gap-1.5" data-testid="story-text-problem">
                <AlertTriangle aria-hidden className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                Line {p.line}: {p.message}
              </li>
            ))}
          </ul>
        )}

        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Style" hint="Added to every scene. Keeps the look the same across the story.">
            <Input value={v.style} onChange={(e) => onChange({ style: e.target.value })} maxLength={STORY_LOOK_MAX} testId="story-style" />
          </Field>
          <Field label="Outfit (optional)" hint="What they wear in every scene, e.g. “a red wool coat”.">
            <Input value={v.outfit} onChange={(e) => onChange({ outfit: e.target.value })} maxLength={STORY_LOOK_MAX} testId="story-outfit" />
          </Field>
        </div>
        <Field label="Aspect">
          <SegmentedControl label="Aspect" options={ASPECT_OPTIONS} value={v.aspect} onValueChange={(a) => onChange({ aspect: a })} testId="story-aspect" />
        </Field>
      </Card>

      <Card className="space-y-5">
        <Field
          label="Voiceover (optional)"
          hint="Read over the whole story in English. A shorter one ends in silence."
          error={scriptIssue ?? undefined}
          aside={
            <span className={cn("text-caption tabular-nums", scriptLen > STORY_VOICEOVER_MAX ? "text-bad" : "text-muted")} data-testid="story-script-count">
              {scriptLen} / {STORY_VOICEOVER_MAX}
            </span>
          }
        >
          <Textarea value={v.script} onChange={(e) => onChange({ script: e.target.value })} dir="auto" rows={4} testId="story-script" placeholder="Leave empty for no voiceover." />
        </Field>
        {v.script !== "" && <VoicePicker value={v.voice} onValueChange={(voice) => onChange({ voice })} />}
        <SpeechWarning script={v.script} scenes={scenes} />
      </Card>

      {error && (
        <Alert tone="bad" testId="story-error">
          {error}
        </Alert>
      )}
      <div className="flex flex-wrap items-center gap-3">
        <Button size="lg" leadingIcon={LayoutGrid} disabled={!canBoard} loading={busy} onClick={onMakeStoryboard} testId="story-make-storyboard">
          Make storyboard ({scenes} image{scenes === 1 ? "" : "s"})
        </Button>
        <Button variant="secondary" leadingIcon={Images} disabled={!canExisting} onClick={onUseExisting} testId="story-use-existing">
          Use my existing images
        </Button>
        {onBackToBoard && (
          <Button variant="ghost" leadingIcon={ArrowRight} onClick={onBackToBoard} testId="story-back-to-board">
            Back to storyboard
          </Button>
        )}
      </div>
      {blocked && (
        <p className="flex items-center gap-1.5 text-caption text-warn" data-testid="story-blocked">
          <AlertTriangle aria-hidden className="h-3.5 w-3.5 shrink-0" />
          {blocked}
        </p>
      )}
      <p className="text-caption text-muted">
        Keyframes take about 30 s each. Then you check them, pick how the scenes join and make the video (about a minute per scene).
      </p>
    </div>
  );
}
