"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { GIVE_UP_AFTER_MS } from "@/hooks/use-photo-polling";
import { usePhotoUploads } from "@/hooks/use-photo-uploads";
import { api, ApiProblem } from "@/lib/api";
import type { Character, Photo } from "@/lib/api-types";
import { CONSENT_VERSION } from "@/lib/schemas";
import { REJECT_TEXT, photoBadgeTitle } from "@/lib/ui-config/photo-status";

/** Where a "One photo" generation is: making the hidden character, uploading, waiting for the face check. */
export type QuickPhase = "idle" | "creating" | "uploading" | "checking";

export const QUICK_PHASE_TEXT: Record<Exclude<QuickPhase, "idle">, string> = {
  creating: "Saving the photo…",
  uploading: "Uploading the photo…",
  checking: "Checking the photo…",
};

/** A plain-words reason the photo cannot be used (shown in the composer, test id quick-photo-problem). */
export type QuickProblem = { title: string; detail: string };

const POLL_MS = 2000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** "Quick photo 12 Dec, 14:05": the hidden character's name (it shows up later under Characters). */
export function quickName(d = new Date()) {
  const day = d.toLocaleDateString("en-GB", { day: "numeric", month: "short" });
  const time = d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
  return `Quick photo ${day}, ${time}`;
}

function rejectProblem(p: Photo): QuickProblem {
  const text = p.rejectReason ? REJECT_TEXT[p.rejectReason] : null;
  return text ? { title: text.label, detail: text.fix } : { title: "This photo can't be used", detail: "Try a clear photo of one face." };
}

/**
 * "One photo" on Create: one picked photo plus consent become a character behind the scenes (the normal character
 * and photo APIs), and `run()` waits for its face check. Resolves with the ready character, or null after showing
 * why not (`problem`); a rejected photo's character is deleted again so the list does not fill with leftovers.
 */
export function useQuickPhoto() {
  const uploads = usePhotoUploads();
  const [consent, setConsent] = useState(false);
  const [phase, setPhase] = useState<QuickPhase>("idle");
  const [problem, setProblem] = useState<QuickProblem | null>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const item = uploads.items[0] ?? null;
  const { items, remove, addFiles, uploadAll, clearUploaded } = uploads;

  /** Keeps one photo: a new pick replaces the old one. */
  const pick = useCallback(
    (files: File[]) => {
      if (!files.length) return;
      items.forEach((i) => remove(i.key));
      setProblem(null);
      addFiles(files.slice(0, 1));
    },
    [items, remove, addFiles],
  );

  /** The missing piece before Generate can run, or null. */
  const missing = !item ? "Add a photo" : item.status === "resizing" ? "Preparing the photo…" : item.status === "failed" ? "Pick another photo" : !consent ? "Confirm consent" : null;

  async function waitForCheck(characterId: string, photoId: string): Promise<{ character: Character } | { problem: QuickProblem }> {
    const deadline = Date.now() + GIVE_UP_AFTER_MS;
    while (alive.current) {
      await sleep(POLL_MS);
      if (document.hidden) continue; // no polling from a background tab (Neon compute hours)
      const { data } = await api<{ data: Photo[] }>(`/api/v1/characters/${characterId}/photos`);
      const p = data.find((x) => x.id === photoId);
      if (!p) return { problem: { title: "The photo is gone", detail: "Pick the photo again." } };
      if (p.status === "rejected") return { problem: rejectProblem(p) };
      if (p.status === "uploaded" && p.analysisError) return { problem: { title: "The photo check failed", detail: photoBadgeTitle(p) } };
      if (p.status === "accepted") {
        const c = await api<Character>(`/api/v1/characters/${characterId}`);
        if (c.readiness.canUseInstantId) return { character: c };
      }
      if (Date.now() > deadline) return { problem: { title: "The photo check is taking too long", detail: "Try again in a few minutes." } };
    }
    return { problem: { title: "Stopped", detail: "The page was closed." } };
  }

  async function discard(characterId: string) {
    try {
      await api(`/api/v1/characters/${characterId}`, { method: "DELETE" });
    } catch {
      // best effort: a leftover quick character can be deleted from Characters
    }
  }

  /** Names are unique per user: a second quick photo in the same minute gets " (2)", " (3)"… */
  async function createQuickCharacter(): Promise<Character> {
    const base = quickName();
    for (let i = 1; ; i++) {
      try {
        return await api<Character>("/api/v1/characters", {
          method: "POST",
          json: { name: i === 1 ? base : `${base} (${i})`, consent: { accepted: true, version: CONSENT_VERSION } },
        });
      } catch (e) {
        if (!(e instanceof ApiProblem && e.code === "CHARACTER_NAME_TAKEN") || i >= 20) throw e;
      }
    }
  }

  /** Creates the hidden character, uploads the photo and waits for the face check. */
  async function run(): Promise<Character | null> {
    if (missing) return null;
    setProblem(null);
    let created: Character | null = null;
    try {
      setPhase("creating");
      created = await createQuickCharacter();
      setPhase("uploading");
      const photos = await uploadAll(created.id);
      if (photos.length === 0) {
        await discard(created.id);
        setProblem({ title: "The photo did not upload", detail: "Check your connection and try again." });
        return null;
      }
      setPhase("checking");
      const verdict = await waitForCheck(created.id, photos[0].id);
      if ("problem" in verdict) {
        await discard(created.id);
        clearUploaded(); // pick another photo
        setProblem(verdict.problem);
        return null;
      }
      clearUploaded();
      return verdict.character;
    } catch (e) {
      if (created) await discard(created.id);
      setProblem({ title: "That did not work", detail: e instanceof ApiProblem ? (e.problem.detail ?? e.problem.title) : String(e instanceof Error ? e.message : e) });
      return null;
    } finally {
      if (alive.current) setPhase("idle");
    }
  }

  return { item, items, pick, remove, consent, setConsent, phase, problem, missing, run };
}
