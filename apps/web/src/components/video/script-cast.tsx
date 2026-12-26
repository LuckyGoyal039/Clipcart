"use client";
import { ArrowLeft, Clapperboard, Mic, RefreshCw, Sparkles } from "lucide-react";
import { cn } from "@/components/ds/_internal/cn";
import { Alert } from "@/components/ds/alert/alert";
import { Button } from "@/components/ds/button/button";
import { Card } from "@/components/ds/card/card";
import { Field } from "@/components/ds/field/field";
import { ImageFrame } from "@/components/ds/image-frame/image-frame";
import { Input } from "@/components/ds/input/input";
import { SegmentedControl } from "@/components/ds/segmented-control/segmented-control";
import { Select, type SelectOption } from "@/components/ds/select/select";
import type { CastSource } from "@/hooks/use-script-draft";
import { SCRIPT_DESC_MAX, type ScriptGender } from "@/lib/script-schemas";
import { NARRATOR_VOICE, VOICES, type VoiceId } from "@/lib/voices";
import { UPLOAD_PHASE_TEXT, type UploadPhase } from "./script-uploads";

/** What a cast row's picture slot shows. */
export type CastSlot =
  /** No picture yet (an AI portrait not made, nothing picked). */
  | { kind: "empty" }
  /** The newest AI portrait of this character. */
  | { kind: "ai"; state: "loading" | "ready" | "failed"; thumbnailUrl: string | null }
  /** An image from the Write step being turned into a character (upload + face check). */
  | { kind: "upload"; previewUrl: string; phase: UploadPhase | "waiting" | "done" }
  /** One of the user's characters (its accepted photo). */
  | { kind: "character"; name: string; thumbnailUrl: string | null };

export type CastRowView = {
  key: string;
  name: string;
  description: string;
  gender: ScriptGender;
  voice: VoiceId;
  source: CastSource;
  slot: CastSlot;
  /** The picture is ready (Generate needs every row ready). */
  ready: boolean;
  /** The picked character (source "character"), the picked image (source "upload"). */
  characterId: string | null;
  imageKey: string | null;
  /** Why the picture could not be used (a rejected photo, no free character slot); shown until the next choice. */
  notice: { title: string; detail: string } | null;
};

export type CastCharacterOption = { id: string; name: string };
export type CastImageOption = { key: string; name: string };

export type ScriptCastProps = {
  rows: CastRowView[];
  /** The user's characters with an accepted photo ("Use my character"). */
  characters: CastCharacterOption[];
  /** The images added on the Write step that can still be used. */
  images: CastImageOption[];
  /** The narrator's voice, or null when the narrator is off. */
  narratorVoice: VoiceId | null;
  /** Speakers past the on-screen limit: they talk off screen in a default voice. */
  offScreen: string[];
  onDescription: (key: string, description: string) => void;
  onGender: (key: string, gender: ScriptGender) => void;
  onVoice: (key: string, voice: VoiceId) => void;
  onSource: (key: string, source: CastSource) => void;
  /** Make (or re-roll) this character's AI portrait. */
  onPortrait: (key: string) => void;
  onPickCharacter: (key: string, characterId: string) => void;
  onPickImage: (key: string, imageKey: string) => void;
  onNarratorVoice: (voice: VoiceId) => void;
  /** Make the AI portraits of every row still without a picture (one request). */
  onMakeAll: () => void;
  onBack: () => void;
  onGenerate: () => void;
  /** Rows whose portrait request is on its way. */
  portraitBusy: string[];
  makingAll?: boolean;
  generating?: boolean;
  /** Why pictures cannot be made right now (daily images, switched off); null = fine. */
  blocked?: string | null;
  error?: string | null;
  /** The live estimate line from the Write step. */
  estimate?: string | null;
  className?: string;
};

const GENDERS: { value: ScriptGender; label: string; testId: string }[] = [
  { value: "female", label: "Woman", testId: "script-cast-gender-female" },
  { value: "male", label: "Man", testId: "script-cast-gender-male" },
  { value: "neutral", label: "Neutral", testId: "script-cast-gender-neutral" },
];

/** Every voice, this gender's first ("Female 2 · US English"); the narrator's own voice last. */
export function voiceOptions(gender: ScriptGender | "narrator"): SelectOption[] {
  const rank = (v: (typeof VOICES)[number]) =>
    gender === "narrator" ? (v.id === NARRATOR_VOICE ? 0 : 1) : v.id === NARRATOR_VOICE ? 3 : gender === "neutral" || v.gender === gender ? 0 : 1;
  return [...VOICES]
    .map((v, i) => ({ v, i }))
    .sort((a, b) => rank(a.v) - rank(b.v) || a.i - b.i)
    .map(({ v }) => ({ value: v.id, label: `${v.label} · ${v.description}` }));
}

const slotText = (row: CastRowView): string => {
  const s = row.slot;
  if (s.kind === "upload") return s.phase === "waiting" ? "Waiting to upload…" : s.phase === "done" ? "Photo accepted" : UPLOAD_PHASE_TEXT[s.phase];
  if (s.kind === "ai") return s.state === "loading" ? "Making the portrait…" : s.state === "failed" ? "The portrait failed: re-roll it" : "AI portrait";
  if (s.kind === "character") return s.name;
  return "No picture yet";
};

/**
 * Step 2 of "New video" (Cast): a row per on-screen character with its picture (an AI portrait made from the
 * description with re-roll, an image from the Write step, or one of the user's characters), the description, a
 * gender chip and the voice; a Narrator row when the narrator is on. Generate is enabled once every picture is ready.
 */
export function ScriptCast({
  rows,
  characters,
  images,
  narratorVoice,
  offScreen,
  onDescription,
  onGender,
  onVoice,
  onSource,
  onPortrait,
  onPickCharacter,
  onPickImage,
  onNarratorVoice,
  onMakeAll,
  onBack,
  onGenerate,
  portraitBusy,
  makingAll = false,
  generating = false,
  blocked,
  error,
  estimate,
  className,
}: ScriptCastProps) {
  const notReady = rows.filter((r) => !r.ready).length;
  const needPortrait = rows.filter((r) => r.source === "ai" && r.slot.kind === "empty").length;
  const busy = generating;
  return (
    <div className={cn("space-y-6", className)} data-testid="script-cast">
      {rows.length === 0 ? (
        <Card>
          <p className="text-sm text-fg" data-testid="script-cast-none">
            Nobody speaks in this story, so it is told by the narrator over wide shots. No pictures needed.
          </p>
        </Card>
      ) : (
        <ul className="space-y-4">
          {rows.map((r) => (
            <CastRow
              key={r.key}
              row={r}
              characters={characters}
              images={images}
              busy={busy}
              portraitBusy={portraitBusy.includes(r.key) || (makingAll && r.source === "ai" && r.slot.kind === "empty")}
              blocked={blocked ?? null}
              onDescription={onDescription}
              onGender={onGender}
              onVoice={onVoice}
              onSource={onSource}
              onPortrait={onPortrait}
              onPickCharacter={onPickCharacter}
              onPickImage={onPickImage}
            />
          ))}
        </ul>
      )}

      {offScreen.length > 0 && (
        <p className="text-caption text-muted" data-testid="script-cast-offscreen">
          Also speaking, off screen: {offScreen.join(", ")}.
        </p>
      )}

      {narratorVoice && (
        <Card padding="sm" className="flex flex-wrap items-center gap-3" testId="script-cast-narrator">
          <span className="grid h-12 w-12 shrink-0 place-items-center rounded-xl bg-surface-2 text-muted">
            <Mic aria-hidden className="h-5 w-5" />
          </span>
          <div className="min-w-0 flex-1">
            <p className="font-medium text-fg">Narrator</p>
            <p className="text-caption text-muted">Reads the action lines.</p>
          </div>
          <Field label="Narrator voice" hideLabel className="w-full sm:w-64">
            <Select
              options={voiceOptions("narrator")}
              value={narratorVoice}
              onChange={(e) => onNarratorVoice(e.target.value as VoiceId)}
              disabled={busy}
              testId="script-narrator-voice"
            />
          </Field>
        </Card>
      )}

      {error && (
        <Alert tone="bad" testId="script-error">
          {error}
        </Alert>
      )}
      {blocked && (
        <p className="text-caption text-warn" data-testid="script-blocked">
          {blocked}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-3">
        <Button size="lg" leadingIcon={Clapperboard} disabled={notReady > 0 || busy} loading={generating} onClick={onGenerate} testId="script-generate">
          Generate video
        </Button>
        {needPortrait > 0 && (
          <Button variant="secondary" leadingIcon={Sparkles} disabled={busy || !!blocked} loading={makingAll} onClick={onMakeAll} testId="script-portraits-all">
            Make {needPortrait} AI portrait{needPortrait === 1 ? "" : "s"}
          </Button>
        )}
        <Button variant="ghost" leadingIcon={ArrowLeft} disabled={busy} onClick={onBack} testId="script-back">
          Back to the story
        </Button>
      </div>
      <p className="text-caption text-muted" data-testid="script-cast-missing">
        {notReady > 0
          ? `${notReady} character${notReady === 1 ? "" : "s"} still need${notReady === 1 ? "s" : ""} a picture.`
          : `Ready${estimate ? `: ${estimate}` : ""}. A story video takes about 4 minutes of work per minute of video.`}
      </p>
    </div>
  );
}

function CastRow({
  row: r,
  characters,
  images,
  busy,
  portraitBusy,
  blocked,
  onDescription,
  onGender,
  onVoice,
  onSource,
  onPortrait,
  onPickCharacter,
  onPickImage,
}: {
  row: CastRowView;
  characters: CastCharacterOption[];
  images: CastImageOption[];
  busy: boolean;
  portraitBusy: boolean;
  blocked: string | null;
} & Pick<ScriptCastProps, "onDescription" | "onGender" | "onVoice" | "onSource" | "onPortrait" | "onPickCharacter" | "onPickImage">) {
  const sources: { value: CastSource; label: string; testId: string; disabled?: boolean }[] = [
    { value: "ai", label: "AI portrait", testId: "script-cast-source-ai" },
    { value: "upload", label: "My image", testId: "script-cast-source-upload", disabled: images.length === 0 && r.source !== "upload" },
    { value: "character", label: "My character", testId: "script-cast-source-character", disabled: characters.length === 0 && r.source !== "character" },
  ];
  const s = r.slot;
  const src = s.kind === "ai" ? s.thumbnailUrl : s.kind === "upload" ? s.previewUrl : s.kind === "character" ? s.thumbnailUrl : null;
  const frameState =
    (s.kind === "ai" && s.state === "loading") || (s.kind === "upload" && s.phase !== "done") || portraitBusy
      ? "loading"
      : s.kind === "ai" && s.state === "failed"
        ? "error"
        : src
          ? "ready"
          : "empty";
  const nameId = `cast-${r.key.replace(/[^a-z0-9]+/gi, "-")}`;
  return (
    <li>
      <Card className="grid gap-4 sm:grid-cols-[8rem_minmax(0,1fr)]" testId="script-cast-row" data-key={r.key} data-ready={r.ready ? "true" : "false"} role="group" aria-labelledby={nameId}>
        <div className="space-y-2">
          <ImageFrame
            src={src}
            alt={src ? `Picture of ${r.name}` : ""}
            state={frameState}
            data-state={frameState}
            errorLabel="Portrait failed"
            aspect="square"
            radius="md"
            className="w-32 max-w-full"
            testId="script-cast-picture"
            data-kind={s.kind}
          />
          <p className="text-caption text-muted" data-testid="script-cast-picture-state" aria-live="polite">
            {slotText(r)}
          </p>
          {r.source === "ai" && (
            <Button
              variant="secondary"
              size="sm"
              leadingIcon={s.kind === "empty" ? Sparkles : RefreshCw}
              disabled={busy || !!blocked || (s.kind === "ai" && s.state === "loading")}
              loading={portraitBusy}
              onClick={() => onPortrait(r.key)}
              testId="script-cast-portrait"
            >
              {s.kind === "empty" ? "Make portrait" : "Re-roll"}
            </Button>
          )}
        </div>

        <div className="min-w-0 space-y-3">
          <h3 id={nameId} className="truncate text-lg font-semibold text-fg" dir="auto" data-testid="script-cast-name">
            {r.name}
          </h3>
          <SegmentedControl
            label={`Picture of ${r.name}`}
            options={sources}
            value={r.source}
            onValueChange={(v) => onSource(r.key, v)}
            disabled={busy}
            testId="script-cast-source"
          />
          {r.source === "upload" && (
            <Field label="Image">
              <Select
                options={images.map((i) => ({ value: i.key, label: i.name }))}
                placeholder="Pick an image"
                value={r.imageKey ?? ""}
                onChange={(e) => onPickImage(r.key, e.target.value)}
                disabled={busy || (s.kind === "upload" && s.phase !== "done" && s.phase !== "waiting")}
                testId="script-cast-image"
              />
            </Field>
          )}
          {r.source === "character" && (
            <Field label="Character">
              <Select
                options={characters.map((c) => ({ value: c.id, label: c.name }))}
                placeholder="Pick a character"
                value={r.characterId ?? ""}
                onChange={(e) => onPickCharacter(r.key, e.target.value)}
                disabled={busy}
                testId="script-cast-character"
              />
            </Field>
          )}
          {r.notice && (
            <Alert tone="warn" title={r.notice.title} testId="script-cast-notice">
              {r.notice.detail}
            </Alert>
          )}
          <Field label="Description" hint={r.source === "ai" ? "Shapes the AI portrait: age, hair, clothes. Re-roll after a change." : undefined}>
            <Input
              value={r.description}
              onChange={(e) => onDescription(r.key, e.target.value)}
              maxLength={SCRIPT_DESC_MAX}
              placeholder="e.g. a woman in her 30s with short dark hair"
              dir="auto"
              disabled={busy}
              testId="script-cast-description"
            />
          </Field>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Gender">
              <SegmentedControl
                label={`Gender of ${r.name}`}
                options={GENDERS}
                value={r.gender}
                onValueChange={(g) => onGender(r.key, g)}
                disabled={busy}
                shape="pill"
                testId="script-cast-gender"
              />
            </Field>
            <Field label="Voice">
              <Select
                options={voiceOptions(r.gender)}
                value={r.voice}
                onChange={(e) => onVoice(r.key, e.target.value as VoiceId)}
                disabled={busy}
                testId="script-cast-voice"
              />
            </Field>
          </div>
        </div>
      </Card>
    </li>
  );
}
