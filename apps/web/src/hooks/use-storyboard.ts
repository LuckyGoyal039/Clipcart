"use client";
import { useCallback, useEffect, useState } from "react";
import { STORY_JOINS, type StoryJoin } from "@/lib/story-schemas";
import { storyScenes, type StorySequence } from "@/lib/story-script";
import { VIDEO_CAMERAS, type VideoCamera } from "@/lib/video-schemas";
import { DEFAULT_VOICE, VOICE_IDS, type VoiceId } from "@/lib/voices";

/** The /story aspects: the keyframes' layout and the video's aspect, one choice. */
export const STORY_ASPECTS = ["landscape", "portrait", "square"] as const;
export type StoryAspect = (typeof STORY_ASPECTS)[number];

/** The default look: no "still" or "photo" words, which push a video model toward a static shot. */
export const DEFAULT_STORY_STYLE = "cinematic, natural light, consistent colours";

/** One scene card of the storyboard. Ids only (never a signed URL): thumbnails are fetched fresh. */
export type StoryCard = {
  /** Stable React key. */
  key: string;
  /** The scene line as written (the keyframe prompt's first part and the default motion). */
  line: string;
  seq: number;
  place: string;
  /** Keyframe candidates, oldest first: the storyboard's keyframe, re-rolls, images picked from the library. */
  generationIds: string[];
  /** The image this scene uses (null until one is ready or picked). */
  pick: { generationId: string; imageId: string } | null;
  motion: string;
  camera: VideoCamera;
  /** The seam before this scene (scene 1: always cut). */
  join: StoryJoin;
};

export type StoryDraft = {
  v: 1;
  step: "write" | "board";
  characterId: string | null;
  text: string;
  style: string;
  outfit: string;
  aspect: StoryAspect;
  script: string;
  voice: VoiceId;
  /** The storyboard pack (null for "use my existing images"). */
  packId: string | null;
  cards: StoryCard[];
  /** The Idempotency-Key of "Make storyboard": one per draft, so a double click, a retry or a reload never makes a
   * second pack; a new one whenever what the storyboard is made from changes (BOARD_INPUTS). */
  boardKey: string;
};

export const EMPTY_DRAFT: StoryDraft = {
  v: 1,
  step: "write",
  characterId: null,
  text: "",
  style: DEFAULT_STORY_STYLE,
  outfit: "",
  aspect: "landscape",
  script: "",
  voice: DEFAULT_VOICE,
  packId: null,
  cards: [],
  boardKey: "",
};

/** The draft fields the storyboard POST is made from: changing any of them gives the draft a new boardKey. */
const BOARD_INPUTS = ["characterId", "text", "style", "outfit", "aspect"] as const;

/** An empty draft with its own storyboard key. */
const freshDraft = (): StoryDraft => ({ ...EMPTY_DRAFT, boardKey: crypto.randomUUID() });

const KEY_PREFIX = "clipcart:story-draft:v1:";
const keyOf = (userId: string) => `${KEY_PREFIX}${userId}`;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const newKey = () => `c${Math.random().toString(36).slice(2, 10)}`;

/** Cards for parsed sequences: default seams (cut inside a sequence, dissolve between), motion = the line. */
export function cardsFor(sequences: StorySequence[], generationIds: string[] = []): StoryCard[] {
  return storyScenes(sequences).map((s, i, all) => ({
    key: newKey(),
    line: s.line,
    seq: s.seq,
    place: s.place,
    generationIds: generationIds[i] ? [generationIds[i]] : [],
    pick: null,
    motion: s.line,
    camera: "auto",
    join: i === 0 || all[i - 1].seq === s.seq ? "cut" : "dissolve",
  }));
}

type RawCard = Record<string, unknown> & { pick?: Record<string, unknown> | null };

/** A stored draft, checked field by field (anything malformed falls back to the default; never throws). */
export function readDraft(raw: string | null): StoryDraft {
  if (!raw) return freshDraft();
  let d: Record<string, unknown>;
  try {
    d = JSON.parse(raw);
  } catch {
    return freshDraft();
  }
  if (!d || typeof d !== "object" || d.v !== 1) return freshDraft();
  const str = (x: unknown, fallback = "") => (typeof x === "string" ? x : fallback);
  const id = (x: unknown): string | null => (typeof x === "string" && UUID.test(x) ? x : null);
  const cards = (Array.isArray(d.cards) ? (d.cards as RawCard[]) : []).flatMap((c): StoryCard[] => {
    if (!c || typeof c !== "object" || typeof c.line !== "string") return [];
    const gens = Array.isArray(c.generationIds) ? c.generationIds.flatMap((g) => (id(g) ? [g as string] : [])) : [];
    const pg = c.pick ? id(c.pick.generationId) : null;
    const pi = c.pick ? id(c.pick.imageId) : null;
    return [
      {
        key: str(c.key) || newKey(),
        line: c.line,
        seq: typeof c.seq === "number" && Number.isInteger(c.seq) && c.seq >= 0 ? c.seq : 0,
        place: str(c.place),
        generationIds: gens,
        pick: pg && pi ? { generationId: pg, imageId: pi } : null,
        motion: str(c.motion, c.line),
        camera: (VIDEO_CAMERAS as readonly string[]).includes(str(c.camera)) ? (c.camera as VideoCamera) : "auto",
        join: (STORY_JOINS as readonly string[]).includes(str(c.join)) ? (c.join as StoryJoin) : "cut",
      },
    ];
  });
  return {
    v: 1,
    step: d.step === "board" && cards.length > 0 ? "board" : "write",
    characterId: id(d.characterId),
    text: str(d.text),
    style: str(d.style, DEFAULT_STORY_STYLE),
    outfit: str(d.outfit),
    aspect: (STORY_ASPECTS as readonly string[]).includes(str(d.aspect)) ? (d.aspect as StoryAspect) : "landscape",
    script: str(d.script),
    voice: (VOICE_IDS as readonly string[]).includes(str(d.voice)) ? (d.voice as VoiceId) : DEFAULT_VOICE,
    packId: id(d.packId),
    cards,
    boardKey: id(d.boardKey) ?? crypto.randomUUID(),
  };
}

/** Forget every stored story draft in this browser (sign-out). */
export function clearStoryDrafts(): void {
  try {
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const k = localStorage.key(i);
      if (k?.startsWith(KEY_PREFIX)) localStorage.removeItem(k);
    }
  } catch {
    // Storage blocked: nothing was stored either.
  }
}

function readStored(userId: string): string | null {
  try {
    return localStorage.getItem(keyOf(userId));
  } catch {
    return null;
  }
}

/**
 * The /story draft (the text, the look, the storyboard cards and the voiceover), kept in this browser's localStorage
 * per user so a reload or a trip to another page does not lose a 36-scene storyboard. Not shared across devices
 * (v1). Read once when the component mounts (mount it only in the browser, after the user is known, keyed by the
 * user id), saved on every change, cleared after a successful Make (and on sign-out).
 */
export function useStoryboard(userId: string) {
  const [draft, setDraft] = useState<StoryDraft>(() => readDraft(readStored(userId)));

  useEffect(() => {
    try {
      localStorage.setItem(keyOf(userId), JSON.stringify(draft));
    } catch {
      // Full or blocked storage: the draft just does not survive a reload.
    }
  }, [userId, draft]);

  const update = useCallback(
    (patch: Partial<StoryDraft>) =>
      setDraft((d) => {
        const next = { ...d, ...patch };
        // New storyboard inputs, new key: a replay of the old key would return the old pack.
        return BOARD_INPUTS.some((k) => next[k] !== d[k]) && patch.boardKey === undefined ? { ...next, boardKey: crypto.randomUUID() } : next;
      }),
    [],
  );
  const updateCard = useCallback(
    (key: string, patch: Partial<StoryCard> | ((c: StoryCard) => Partial<StoryCard>)) =>
      setDraft((d) => ({ ...d, cards: d.cards.map((c) => (c.key === key ? { ...c, ...(typeof patch === "function" ? patch(c) : patch) } : c)) })),
    [],
  );
  const removeCard = useCallback(
    (key: string) =>
      setDraft((d) => {
        const cards = d.cards.filter((c) => c.key !== key);
        // The new first scene has no seam before it; a continue that now crosses sequences becomes a dissolve.
        return {
          ...d,
          cards: cards.map((c, i): StoryCard =>
            i === 0 ? { ...c, join: "cut" } : c.join === "continue" && cards[i - 1].seq !== c.seq ? { ...c, join: "dissolve" } : c,
          ),
        };
      }),
    [],
  );
  /** Back to an empty draft with a new storyboard key (the save effect then stores the empty one). */
  const clear = useCallback(() => setDraft(freshDraft()), []);

  return { draft, update, updateCard, removeCard, clear };
}
