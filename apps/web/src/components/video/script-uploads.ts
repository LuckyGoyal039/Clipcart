"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { GIVE_UP_AFTER_MS } from "@/hooks/use-photo-polling";
import { api, ApiProblem } from "@/lib/api";
import type { Character, Page, Photo, UploadTicket } from "@/lib/api-types";
import { preparePhoto, putWithProgress, type PreparedPhoto } from "@/lib/resize";
import { CONSENT_VERSION } from "@/lib/schemas";
import { REJECT_TEXT, photoBadgeTitle } from "@/lib/ui-config/photo-status";
import { storyCharacterName } from "./script-images";

export { imageNameKey, mapImagesToCast, storyCharacterName } from "./script-images";

/** At most this many images can be added to a story (one per on-screen character). */
export const SCRIPT_IMAGES_MAX = 8;
/** What the picker takes before resizing (the browser shrinks it to the 5 MB photo limit). */
export const SCRIPT_IMAGE_MAX_BYTES = 10 * 1024 * 1024;

/** An image picked on the Write step. Kept in memory only (never in the saved draft). */
export type ScriptImage = {
  key: string;
  name: string;
  previewUrl: string;
  status: "preparing" | "ready" | "failed";
  error?: string;
  prepared?: PreparedPhoto;
};

let seq = 0;

/** The images picked for a story: each is resized and checked (size, type) in the browser as soon as it is added. */
export function useScriptImages() {
  const [images, setImages] = useState<ScriptImage[]>([]);
  const ref = useRef(images);
  useEffect(() => {
    ref.current = images;
  }, [images]);
  useEffect(() => () => ref.current.forEach((i) => URL.revokeObjectURL(i.previewUrl)), []);

  const add = useCallback((files: File[]) => {
    const room = Math.max(0, SCRIPT_IMAGES_MAX - ref.current.length);
    const list = files.slice(0, room);
    const fresh = list.map((f): ScriptImage => ({ key: `img${++seq}`, name: f.name, previewUrl: URL.createObjectURL(f), status: "preparing" }));
    setImages((xs) => [...xs, ...fresh]);
    list.forEach(async (f, i) => {
      const key = fresh[i].key;
      try {
        const prepared = await preparePhoto(f);
        setImages((xs) => xs.map((x): ScriptImage => (x.key === key ? { ...x, status: "ready", prepared } : x)));
      } catch (e) {
        setImages((xs) => xs.map((x): ScriptImage => (x.key === key ? { ...x, status: "failed", error: e instanceof Error ? e.message : String(e) } : x)));
      }
    });
  }, []);

  const remove = useCallback((key: string) => {
    setImages((xs) => {
      const it = xs.find((x) => x.key === key);
      if (it) URL.revokeObjectURL(it.previewUrl);
      return xs.filter((x) => x.key !== key);
    });
  }, []);

  return { images, add, remove };
}

export type UploadPhase = "creating" | "uploading" | "checking";
export const UPLOAD_PHASE_TEXT: Record<UploadPhase, string> = {
  creating: "Saving the picture…",
  uploading: "Uploading…",
  checking: "Checking photo…",
};

export type UploadOutcome =
  | { ok: true; characterId: string; photoId: string }
  /** noSlot: every character slot is taken (the row offers an AI portrait instead). */
  | { ok: false; noSlot: boolean; title: string; detail: string };

const POLL_MS = 2000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const lower = (s: string) => s.trim().toLocaleLowerCase();

async function listCharacters(): Promise<Character[]> {
  return (await api<Page<Character>>("/api/v1/characters?limit=50")).data;
}

/**
 * Turns one picked image into an accepted photo of the character "<Name> (story)", with the normal character and photo
 * APIs: reuse that character when it exists, else create it if a character slot is free (never more than the limit);
 * upload; wait for the face check. A rejected photo's new character is deleted again. Never throws.
 */
export async function uploadCastImage(
  name: string,
  image: PreparedPhoto,
  opts: { characterLimit: number; onPhase: (p: UploadPhase) => void; alive: () => boolean },
): Promise<UploadOutcome> {
  const want = storyCharacterName(name);
  let created: string | null = null;
  try {
    opts.onPhase("creating");
    const all = await listCharacters();
    let character = all.find((c) => lower(c.name) === lower(want)) ?? null;
    if (!character) {
      if (all.length >= opts.characterLimit) return noSlot(opts.characterLimit);
      try {
        character = await api<Character>("/api/v1/characters", { method: "POST", json: { name: want, consent: { accepted: true, version: CONSENT_VERSION } } });
        created = character.id;
      } catch (e) {
        if (e instanceof ApiProblem && e.code === "CHARACTER_LIMIT") return noSlot(opts.characterLimit);
        if (!(e instanceof ApiProblem && e.code === "CHARACTER_NAME_TAKEN")) throw e;
        // Made a moment ago (another row, another tab): use it.
        character = (await listCharacters()).find((c) => lower(c.name) === lower(want)) ?? null;
        if (!character) throw e;
      }
    }
    opts.onPhase("uploading");
    const { uploads } = await api<{ uploads: UploadTicket[] }>(`/api/v1/characters/${character.id}/photos/uploads`, {
      method: "POST",
      json: { files: [{ fileName: `${want}.${image.contentType.split("/")[1] ?? "jpg"}`.slice(0, 200), contentType: image.contentType, sizeBytes: image.blob.size }] },
    });
    const t = uploads[0];
    await putWithProgress(t.uploadUrl, image.blob, t.headers, () => {});
    await api(`/api/v1/characters/${character.id}/photos/complete`, { method: "POST", json: { photoIds: [t.photoId] } });
    opts.onPhase("checking");
    const verdict = await waitForCheck(character.id, t.photoId, opts.alive);
    if (verdict.ok) return { ok: true, characterId: character.id, photoId: t.photoId };
    if (created) await discard(created);
    return verdict;
  } catch (e) {
    if (created) await discard(created);
    return { ok: false, noSlot: false, title: "The picture did not upload", detail: e instanceof ApiProblem ? (e.problem.detail ?? e.problem.title) : e instanceof Error ? e.message : String(e) };
  }
}

const noSlot = (limit: number): UploadOutcome => ({
  ok: false,
  noSlot: true,
  title: "No free character slot — use an AI portrait",
  detail: `You already have ${limit} characters, so this picture can't become one. Delete a character to use it.`,
});

async function discard(characterId: string) {
  try {
    await api(`/api/v1/characters/${characterId}`, { method: "DELETE" });
  } catch {
    // best effort: a leftover can be deleted from Characters
  }
}

async function waitForCheck(characterId: string, photoId: string, alive: () => boolean): Promise<UploadOutcome> {
  const deadline = Date.now() + GIVE_UP_AFTER_MS;
  while (alive()) {
    await sleep(POLL_MS);
    if (document.hidden) continue; // no polling from a background tab
    const { data } = await api<{ data: Photo[] }>(`/api/v1/characters/${characterId}/photos`);
    const p = data.find((x) => x.id === photoId);
    if (!p) return { ok: false, noSlot: false, title: "The picture is gone", detail: "Add it again." };
    if (p.status === "rejected") {
      const text = p.rejectReason ? REJECT_TEXT[p.rejectReason] : null;
      return { ok: false, noSlot: false, title: text?.label ?? "This picture can't be used", detail: text?.fix ?? "Use a clear photo of one face." };
    }
    if (p.status === "uploaded" && p.analysisError) return { ok: false, noSlot: false, title: "The photo check failed", detail: photoBadgeTitle(p) };
    if (p.status === "accepted") return { ok: true, characterId, photoId };
    if (Date.now() > deadline) return { ok: false, noSlot: false, title: "The photo check is taking too long", detail: "Use an AI portrait, or try again in a few minutes." };
  }
  return { ok: false, noSlot: false, title: "Stopped", detail: "The page was closed." };
}
