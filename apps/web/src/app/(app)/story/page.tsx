"use client";
import { useRouter } from "next/navigation";
import { useMemo, useState } from "react";
import { PageHeader } from "@/components/ds/page-header/page-header";
import { Skeleton } from "@/components/ds/skeleton/skeleton";
import { LoadError } from "@/components/load-error";
import { StoryboardGrid, effectivePick } from "@/components/video/storyboard-grid";
import { StoryboardWriter, type StoryWriterValues } from "@/components/video/storyboard-writer";
import { problemText } from "@/components/video/use-video-source";
import { VideosOffNotice, useVideosEnabled } from "@/components/video/video-feature";
import { useApi } from "@/hooks/use-api";
import { useStoryImages } from "@/hooks/use-story-images";
import { cardsFor, useStoryboard, type StoryCard } from "@/hooks/use-storyboard";
import { api } from "@/lib/api";
import type { Character, Generation, Me, Page } from "@/lib/api-types";
import { layoutSize } from "@/lib/pack-schemas";
import { parseStoryText, keyframePrompt, storyScenes } from "@/lib/story-script";
import { PACK_NEGATIVE_PROMPT } from "@/lib/ui-config/photo-packs";
import { DEFAULT_VIDEO_CAPABILITIES, type VideoCapabilities } from "@/lib/video-capabilities";
import type { Video } from "@/lib/video-types";
import { voiceLabel } from "@/lib/voices";

/**
 * /story: a long story (up to 36 scenes, about 3 minutes) in two steps. Write: the character, the story text (a line
 * per scene, a blank line per sequence, "@ place" lines), the look and the voiceover. Storyboard: one keyframe per
 * scene (re-roll or swap any), the joins between scenes, then Make video. The draft lives in this browser.
 */
export default function StoryPage() {
  const on = useVideosEnabled();
  return (
    <div>
      <PageHeader
        title="Make a story"
        subtitle="Write it line by line, check a keyframe for every scene, pick how the scenes join, and get one video of up to 3 minutes."
        breadcrumbs={[{ label: "Videos", href: "/videos" }, { label: "Story" }]}
      />
      {on ? <Studio /> : <VideosOffNotice />}
    </div>
  );
}

function Studio() {
  const me = useApi<Me>("/api/v1/me");
  if (me.error && !me.data) return <LoadError error={me.error} onRetry={me.reload} />;
  if (!me.data) return <Skeleton className="h-96" testId="story-loading" />;
  // Keyed by the user: the draft is read from this browser once, for this user.
  return <StoryStudio key={me.data.id} me={me.data} reloadMe={me.reload} />;
}

const isActive = (g: Pick<Generation, "status">) => g.status === "queued" || g.status === "running";

/** Sequence numbers 0, 1, 2… with no gaps (a removed sequence leaves one), and joins that still make sense. */
function normalised(cards: StoryCard[]): { seq: number; join: StoryCard["join"] }[] {
  let seq = 0;
  return cards.map((c, i) => {
    if (i > 0 && c.seq !== cards[i - 1].seq) seq += 1;
    const join = i === 0 ? "cut" : c.join === "continue" && c.seq !== cards[i - 1].seq ? "dissolve" : c.join;
    return { seq, join };
  });
}

function StoryStudio({ me, reloadMe }: { me: Me; reloadMe: () => Promise<void> }) {
  const router = useRouter();
  const { draft, update, updateCard, removeCard, clear } = useStoryboard(me.id);
  const chars = useApi<Page<Character>>("/api/v1/characters?limit=50");
  // What the video engine can make: the camera menus offer only those and Continue needs an end frame.
  const caps = useApi<VideoCapabilities>("/api/v1/videos/capabilities");
  const images = useStoryImages();
  const packPath = draft.step === "board" && draft.packId ? `/api/v1/generations?packId=${draft.packId}&limit=50` : null;
  // The storyboard's keyframes in one list, polled while any is still queued or running (the list re-wakes the worker).
  const pack = useApi<Page<Generation>>(packPath, {
    refetchInterval: (q) => (q.state.data?.data.some(isActive) ? 4000 : false),
    keepPrevious: false,
  });
  const known = useMemo(() => new Map((pack.data?.data ?? []).map((g) => [g.id, g])), [pack.data]);
  // One key per Make: a double click or a retry returns the same video.
  const [idemKey, setIdemKey] = useState(() => crypto.randomUUID());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [rerolling, setRerolling] = useState<string | null>(null);

  const characters = chars.data?.data ?? [];
  const character = characters.find((c) => c.id === draft.characterId) ?? null;
  const parsed = parseStoryText(draft.text);
  const scenes = storyScenes(parsed.sequences);
  const imagesLeft = Math.max(0, me.limits.imagesPerDay - me.usageToday.images);
  const blocked =
    (!me.generationEnabled ? "Image making is switched off right now." : null) ??
    (me.capacity && me.capacity.state !== "ok" ? me.capacity.message : null) ??
    (characters.length === 0 && !chars.loading ? "Create a character first: the storyboard puts them in every scene." : null) ??
    (draft.characterId && !character && !chars.loading ? "Pick who is in the story." : null) ??
    (character && !character.readiness.canUseInstantId ? "This character needs an accepted photo first." : null) ??
    (scenes.length > imagesLeft ? `This needs ${scenes.length} images; you have ${imagesLeft} left today (resets 00:00 UTC).` : null);

  const values: StoryWriterValues = {
    characterId: draft.characterId ?? characters[0]?.id ?? null,
    text: draft.text,
    style: draft.style,
    outfit: draft.outfit,
    aspect: draft.aspect,
    script: draft.script,
    voice: draft.voice,
  };

  async function makeStoryboard() {
    if (busy || !values.characterId) return;
    setBusy(true);
    setError(null);
    try {
      const r = await api<{ packId: string; generations: Generation[] }>("/api/v1/packs/storyboard", {
        method: "POST",
        headers: { "Idempotency-Key": draft.boardKey }, // one per draft: a double click or retry replays the pack
        json: {
          characterId: values.characterId,
          layout: draft.aspect,
          scenes: scenes.map((s) => ({ line: s.line, place: s.place, seq: s.seq })),
          look: { style: draft.style.trim(), outfit: draft.outfit.trim() },
        },
      });
      update({ characterId: values.characterId, packId: r.packId, cards: cardsFor(parsed.sequences, r.generations.map((g) => g.id)), step: "board" });
      void reloadMe(); // usage changed: refresh the daily image count
    } catch (e) {
      setError(problemText(e));
    } finally {
      setBusy(false);
    }
  }

  async function reroll(key: string) {
    const card = draft.cards.find((c) => c.key === key);
    if (!card || rerolling) return;
    setRerolling(key);
    setError(null);
    try {
      // Same prompt and settings as the card's storyboard keyframe when it is loaded; else composed from the card.
      const src = card.generationIds.map((id) => known.get(id)).find((g): g is Generation => !!g && !!g.characterId);
      const size = layoutSize(draft.aspect);
      const body = src
        ? { characterId: src.characterId, faceMethod: src.faceMethod, prompt: src.prompt, negativePrompt: src.negativePrompt, numImages: 1, settings: src.settings }
        : {
            characterId: values.characterId,
            prompt: keyframePrompt(card.line, card.place, { style: draft.style, outfit: draft.outfit }),
            negativePrompt: PACK_NEGATIVE_PROMPT,
            numImages: 1,
            settings: { width: size.w, height: size.h },
          };
      const g = await api<Generation>("/api/v1/generations", { method: "POST", json: body, headers: { "Idempotency-Key": crypto.randomUUID() } });
      updateCard(key, (c) => ({ generationIds: [...c.generationIds, g.id] }));
      void reloadMe();
    } catch (e) {
      setError(problemText(e));
    } finally {
      setRerolling(null);
    }
  }

  async function submit() {
    if (busy) return;
    const picks = draft.cards.map((c) => effectivePick(c, known));
    if (picks.some((p) => !p)) return;
    setBusy(true);
    setError(null);
    const norm = normalised(draft.cards);
    try {
      const video = await api<Video>("/api/v1/videos/story", {
        method: "POST",
        headers: { "Idempotency-Key": idemKey },
        json: {
          scenes: draft.cards.map((c, i) => ({ imageId: picks[i]!.imageId, motion: c.motion, camera: c.camera, seq: norm[i].seq, join: norm[i].join, place: c.place })),
          look: { style: draft.style.trim(), outfit: draft.outfit.trim() },
          aspect: draft.aspect,
          ...(draft.script ? { script: draft.script, voice: draft.voice } : {}),
        },
      });
      clear();
      router.replace(`/videos/${video.id}`);
    } catch (e) {
      setError(problemText(e));
      setIdemKey(crypto.randomUUID());
      setBusy(false);
    }
  }

  if (chars.error && !chars.data) return <LoadError error={chars.error} onRetry={chars.reload} />;
  if ((chars.loading && !chars.data) || (caps.loading && !caps.data && !caps.error)) return <Skeleton className="h-96" testId="story-loading" />;
  const live = caps.data ?? DEFAULT_VIDEO_CAPABILITIES;

  if (draft.step === "write" || draft.cards.length === 0) {
    return (
      <StoryboardWriter
        characters={characters}
        values={values}
        onChange={(patch) => {
          setError(null);
          update(patch);
        }}
        onMakeStoryboard={makeStoryboard}
        onUseExisting={() => update({ characterId: values.characterId, packId: null, cards: cardsFor(parsed.sequences), step: "board" })}
        onBackToBoard={draft.cards.length > 0 ? () => update({ step: "board" }) : undefined}
        blocked={blocked}
        busy={busy}
        error={error}
      />
    );
  }
  return (
    <StoryboardGrid
      cards={draft.cards}
      known={known}
      cameras={live.cameras}
      endFrame={live.endFrame}
      images={images}
      onCardChange={updateCard}
      onReroll={reroll}
      canReroll={!!values.characterId && !blocked?.startsWith("Image making")}
      rerolling={rerolling}
      onRemove={removeCard}
      script={draft.script}
      voiceLabel={draft.script ? voiceLabel(draft.voice) : null}
      onBack={() => {
        setError(null);
        update({ step: "write" });
      }}
      onSubmit={submit}
      busy={busy}
      error={error}
    />
  );
}
