"use client";
import { useCallback, useEffect, useState } from "react";
import {
  SCRIPT_ASPECTS,
  SCRIPT_DEFAULT_MODEL,
  SCRIPT_GENDERS,
  SCRIPT_MODELS,
  type ScriptAspect,
  type ScriptGender,
  type ScriptModel,
} from "@/lib/script-schemas";
import { NARRATOR_VOICE, VOICE_IDS, type VoiceId } from "@/lib/voices";

/** Where a cast member's picture comes from: an AI portrait, an uploaded image, or one of the user's characters. */
export type CastSource = "ai" | "upload" | "character";
export const CAST_SOURCES: readonly CastSource[] = ["ai", "upload", "character"];

/**
 * What the user changed about one character of the story (keyed by the parser's key, so editing the story text never
 * loses a choice). Anything unset follows the story: the description in brackets, the gender from it, the default voice.
 */
export type CastChoice = {
  description?: string;
  gender?: ScriptGender;
  voice?: VoiceId;
  source?: CastSource;
  /** AI portrait generations of this character, oldest first: the newest is used (a re-roll adds one). */
  portraits: string[];
  /** The picked character (source "character", or an upload that passed its photo check) and its photo. */
  characterId: string | null;
  photoId: string | null;
};

export type ScriptDraft = {
  v: 1;
  step: "write" | "cast";
  story: string;
  /** The narrator reads the action lines (off = silent action scenes). */
  narrator: boolean;
  narratorVoice: VoiceId;
  aspect: ScriptAspect;
  style: string;
  /** The video model (the "Video model" dropdown). */
  model: ScriptModel;
  cast: Record<string, CastChoice>;
  /** The Idempotency-Key of Generate: one per draft, so a double click or a retry never makes a second video. */
  submitKey: string;
};

export const emptyChoice = (): CastChoice => ({ portraits: [], characterId: null, photoId: null });

const freshDraft = (): ScriptDraft => ({
  v: 1,
  step: "write",
  story: "",
  narrator: true,
  narratorVoice: NARRATOR_VOICE,
  aspect: "landscape",
  style: "",
  model: SCRIPT_DEFAULT_MODEL,
  cast: {},
  submitKey: crypto.randomUUID(),
});

const KEY_PREFIX = "clipcart:script-draft:v1:";
const keyOf = (userId: string) => `${KEY_PREFIX}${userId}`;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_PORTRAITS = 20;

const isVoice = (x: unknown): x is VoiceId => typeof x === "string" && (VOICE_IDS as readonly string[]).includes(x);
const isGender = (x: unknown): x is ScriptGender => typeof x === "string" && (SCRIPT_GENDERS as readonly string[]).includes(x);
const id = (x: unknown): string | null => (typeof x === "string" && UUID.test(x) ? x : null);

/** A stored draft, checked field by field (anything malformed falls back to the default; never throws). */
export function readScriptDraft(raw: string | null): ScriptDraft {
  if (!raw) return freshDraft();
  let d: Record<string, unknown>;
  try {
    d = JSON.parse(raw);
  } catch {
    return freshDraft();
  }
  if (!d || typeof d !== "object" || d.v !== 1) return freshDraft();
  const cast: Record<string, CastChoice> = {};
  if (d.cast && typeof d.cast === "object" && !Array.isArray(d.cast)) {
    for (const [k, raw] of Object.entries(d.cast as Record<string, unknown>).slice(0, 64)) {
      if (!raw || typeof raw !== "object") continue;
      const c = raw as Record<string, unknown>;
      const characterId = id(c.characterId);
      const photoId = characterId ? id(c.photoId) : null;
      cast[k] = {
        ...(typeof c.description === "string" ? { description: c.description } : {}),
        ...(isGender(c.gender) ? { gender: c.gender } : {}),
        ...(isVoice(c.voice) ? { voice: c.voice } : {}),
        ...(typeof c.source === "string" && (CAST_SOURCES as readonly string[]).includes(c.source) ? { source: c.source as CastSource } : {}),
        portraits: Array.isArray(c.portraits) ? c.portraits.flatMap((g) => (id(g) ? [g as string] : [])).slice(-MAX_PORTRAITS) : [],
        characterId: characterId && photoId ? characterId : null,
        photoId: characterId && photoId ? photoId : null,
      };
    }
  }
  return {
    v: 1,
    step: d.step === "cast" ? "cast" : "write",
    story: typeof d.story === "string" ? d.story : "",
    narrator: typeof d.narrator === "boolean" ? d.narrator : true,
    narratorVoice: isVoice(d.narratorVoice) ? d.narratorVoice : NARRATOR_VOICE,
    aspect: (SCRIPT_ASPECTS as readonly string[]).includes(d.aspect as string) ? (d.aspect as ScriptAspect) : "landscape",
    style: typeof d.style === "string" ? d.style : "",
    model: (SCRIPT_MODELS as readonly string[]).includes(d.model as string) ? (d.model as ScriptModel) : SCRIPT_DEFAULT_MODEL,
    cast,
    submitKey: id(d.submitKey) ?? crypto.randomUUID(),
  };
}

/** Forget every stored story-video draft in this browser (sign-out). */
export function clearScriptDrafts(): void {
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
 * The "New video" draft (the story, the narrator, the shape, the look and every cast choice), kept in this browser's
 * localStorage per user so a reload or a trip to another page loses nothing. Images picked from the computer are not
 * kept (only the character they became once uploaded). Read once on mount (mount it in the browser, keyed by the
 * user id), saved on every change, cleared after a successful Generate and on sign-out.
 */
export function useScriptDraft(userId: string) {
  const [draft, setDraft] = useState<ScriptDraft>(() => readScriptDraft(readStored(userId)));

  useEffect(() => {
    try {
      localStorage.setItem(keyOf(userId), JSON.stringify(draft));
    } catch {
      // Full or blocked storage: the draft just does not survive a reload.
    }
  }, [userId, draft]);

  const update = useCallback((patch: Partial<ScriptDraft>) => setDraft((d) => ({ ...d, ...patch })), []);
  const updateCast = useCallback(
    (key: string, patch: Partial<CastChoice> | ((c: CastChoice) => Partial<CastChoice>)) =>
      setDraft((d) => {
        const cur = d.cast[key] ?? emptyChoice();
        return { ...d, cast: { ...d.cast, [key]: { ...cur, ...(typeof patch === "function" ? patch(cur) : patch) } } };
      }),
    [],
  );
  /** A new Idempotency-Key for Generate (after a refused request: the next try is a new request). */
  const renewSubmitKey = useCallback(() => setDraft((d) => ({ ...d, submitKey: crypto.randomUUID() })), []);
  /** Back to an empty draft (the save effect then stores the empty one). */
  const clear = useCallback(() => setDraft(freshDraft()), []);

  return { draft, update, updateCast, renewSubmitKey, clear };
}
