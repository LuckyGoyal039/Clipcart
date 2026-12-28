"use client";
import { useQueries, useQueryClient } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import { useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { Skeleton } from "@/components/ds/skeleton/skeleton";
import { LoadError } from "@/components/load-error";
import { emptyChoice, useScriptDraft, type CastChoice } from "@/hooks/use-script-draft";
import { useApi } from "@/hooks/use-api";
import { api } from "@/lib/api";
import type { Character, Generation, Me, Page } from "@/lib/api-types";
import { apiKey } from "@/lib/query";
import type { PreparedPhoto } from "@/lib/resize";
import {
  assignCast,
  genderOf,
  parseScript,
  planScript,
  scriptMaxS,
  voicesFor,
  type ScriptGender,
  type ScriptImageRef,
  type ScriptRequest,
} from "@/lib/script-schemas";
import type { Video } from "@/lib/video-types";
import type { VoiceId } from "@/lib/voices";
import { ScriptCast, type CastRowView, type CastSlot } from "./script-cast";
import { mapImagesToCast, uploadCastImage, useScriptImages, type UploadPhase } from "./script-uploads";
import { estimateLine, ScriptWriter } from "./script-writer";
import { problemText } from "./use-video-source";

const POLL_MS = 3000;
const genPath = (id: string) => `/api/v1/generations/${id}`;
const active = (g: Pick<Generation, "status"> | undefined) => !!g && (g.status === "queued" || g.status === "running");

/**
 * "New video" (/videos/new): a story in, one video out. Write (the story, optional images, narrator, shape, look) →
 * Cast (a picture and a voice per character) → Generate (POST /api/v1/videos/script) → the video's page. The draft
 * lives in this browser per user (images only in memory). Mount it in the browser after the user is known.
 */
export function ScriptStudio() {
  const me = useApi<Me>("/api/v1/me");
  if (me.error && !me.data) return <LoadError error={me.error} onRetry={me.reload} />;
  if (!me.data) return <Skeleton className="h-96" testId="script-loading" />;
  // Keyed by the user: the draft is read from this browser once, for this user.
  return <Studio key={me.data.id} me={me.data} reloadMe={me.reload} />;
}

/** The voice a character gets when its gender changed from the story's default: the first of that pool nobody uses. */
function voiceFor(gender: ScriptGender, used: Set<VoiceId>, narrator: VoiceId | null): VoiceId {
  const pool = gender === "neutral" ? [...voicesFor("female", narrator), ...voicesFor("male", narrator)] : voicesFor(gender, narrator);
  return pool.find((v) => !used.has(v)) ?? pool[0];
}

type UploadState = { imageKey: string; phase: UploadPhase | "waiting" };
type UploadJob = { key: string; name: string; imageKey: string; prepared: PreparedPhoto };

/** `obj` without `key`. */
const without = <T,>(obj: Record<string, T>, key: string): Record<string, T> => Object.fromEntries(Object.entries(obj).filter(([k]) => k !== key));

function Studio({ me, reloadMe }: { me: Me; reloadMe: () => Promise<void> }) {
  const router = useRouter();
  const qc = useQueryClient();
  const { draft, update, updateCast, renewSubmitKey, clear } = useScriptDraft(me.id);
  const imgs = useScriptImages();
  const [consent, setConsent] = useState(false);
  const chars = useApi<Page<Character>>("/api/v1/characters?limit=50");
  const [error, setError] = useState<string | null>(null);
  const [generating, setGenerating] = useState(false);
  const [portraitBusy, setPortraitBusy] = useState<string[]>([]);
  const [makingAll, setMakingAll] = useState(false);
  // In memory only: which picked image each character uses, the upload in flight, why a picture was refused.
  const [imageFor, setImageFor] = useState<Record<string, string>>({});
  const [uploads, setUploads] = useState<Record<string, UploadState>>({});
  const [notices, setNotices] = useState<Record<string, { title: string; detail: string }>>({});
  const alive = useRef(true);
  // The uploads run one at a time (each may create a character: never two at once against the character limit).
  const queue = useRef<UploadJob[]>([]);
  const running = useRef(false);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  // Parsing a long story on every key press would make typing lag: the plan follows a step behind.
  const story = useDeferredValue(draft.story);
  const parsed = useMemo(() => parseScript(story), [story]);
  const onScreen = parsed.characters.filter((c) => c.index !== null);
  const narratorWanted = draft.narrator || onScreen.length === 0;
  const plan = useMemo(
    () => (parsed.problems.length === 0 && parsed.scenes.length > 0 ? planScript(parsed, { narrator: narratorWanted, maxS: scriptMaxS(draft.model) }) : null),
    [parsed, narratorWanted, draft.model],
  );
  const narratorOn = plan?.narrator ?? narratorWanted;
  const narratorLocked = onScreen.length === 0 || !!plan?.narratorForced;
  const narratorVoice = narratorOn ? draft.narratorVoice : null;
  const defaults = useMemo(() => assignCast(parsed, narratorVoice), [parsed, narratorVoice]);
  const offScreen = parsed.characters.filter((c) => c.index === null).map((c) => c.name);
  const estimate = plan ? { seconds: plan.seconds, scenes: plan.scenes.length, characters: plan.castSize } : null;

  const characters = useMemo(() => chars.data?.data ?? [], [chars.data]);
  const usable = characters.filter((c) => c.readiness.canUseInstantId && c.readiness.referencePhotoId);
  const readyImages = imgs.images.filter((i) => i.status === "ready");

  // The newest AI portrait of every character, polled while it is made.
  const portraitIds = defaults.map((d) => draft.cast[d.key]?.portraits.at(-1)).filter((x): x is string => !!x);
  const portraitQueries = useQueries({
    queries: portraitIds.map((id) => ({
      queryKey: apiKey(genPath(id)),
      queryFn: () => api<Generation>(genPath(id)),
      refetchInterval: (q: { state: { data?: Generation } }) => (active(q.state.data) || !q.state.data ? POLL_MS : false),
    })),
  });
  const portraits = new Map(portraitIds.map((id, i) => [id, portraitQueries[i]?.data] as const));

  // ------------------------------------------------------------------ rows
  const used = new Set<VoiceId>();
  const rows: (CastRowView & { image: ScriptImageRef | null })[] = defaults.map((d) => {
    const c: CastChoice = draft.cast[d.key] ?? emptyChoice();
    const description = c.description ?? d.description;
    const gender = c.gender ?? (c.description !== undefined ? genderOf(description) : d.gender);
    const voice = c.voice ?? (gender === d.gender && !used.has(d.voice) ? d.voice : voiceFor(gender, used, narratorVoice));
    used.add(voice);
    const imageKey = imageFor[d.key] ?? null;
    const image = imageKey ? readyImages.find((i) => i.key === imageKey) : undefined;
    // An upload with no image left in memory (after a reload) falls back to an AI portrait.
    const source = c.source === "upload" && !image && !uploads[d.key] ? "ai" : (c.source ?? "ai");
    let slot: CastSlot = { kind: "empty" };
    let picture: ScriptImageRef | null = null;
    if (source === "character") {
      const ch = characters.find((x) => x.id === c.characterId);
      if (ch) slot = { kind: "character", name: ch.name, thumbnailUrl: ch.coverPhotoUrl };
      if (ch && c.photoId) picture = { kind: "character_photo", characterId: ch.id, photoId: c.photoId };
    } else if (source === "upload") {
      const up = uploads[d.key];
      if (image) slot = { kind: "upload", previewUrl: image.previewUrl, phase: up?.phase ?? "waiting" };
    } else {
      const id = c.portraits.at(-1);
      const g = id ? portraits.get(id) : undefined;
      if (id) {
        const im = g?.images[0];
        slot = { kind: "ai", state: !g || active(g) ? "loading" : g.status === "succeeded" && im ? "ready" : "failed", thumbnailUrl: im?.thumbnailUrl ?? null };
        if (g?.status === "succeeded" && im) picture = { kind: "generation_image", generationId: g.id, imageId: im.id };
      }
    }
    return {
      key: d.key,
      name: d.name,
      description,
      gender,
      voice,
      source,
      slot,
      ready: picture !== null,
      characterId: source === "character" ? c.characterId : null,
      imageKey: source === "upload" ? imageKey : null,
      notice: notices[d.key] ?? null,
      image: picture,
    };
  });

  const imagesLeft = Math.max(0, me.limits.imagesPerDay - me.usageToday.images);
  const needPortraits = rows.filter((r) => r.source === "ai" && r.slot.kind === "empty").length;
  const blocked =
    (!me.generationEnabled ? "Making pictures and videos is switched off right now." : null) ??
    (me.capacity && me.capacity.state !== "ok" ? me.capacity.message : null) ??
    (needPortraits > imagesLeft ? `The portraits need ${needPortraits} images; you have ${imagesLeft} left today (resets 00:00 UTC).` : null);

  // ------------------------------------------------------------------ uploads: one at a time, from the Cast step
  /** Queue an image for a character (replacing any earlier one still waiting) and start the queue. */
  function enqueueUpload(key: string, imageKey: string, name: string) {
    const image = imgs.images.find((i) => i.key === imageKey);
    if (!image?.prepared || !consent) return;
    queue.current = [...queue.current.filter((j) => j.key !== key), { key, name, imageKey, prepared: image.prepared }];
    setUploads((u) => ({ ...u, [key]: { imageKey, phase: "waiting" } }));
    void pump();
  }

  async function pump() {
    if (running.current) return;
    const job = queue.current.shift();
    if (!job) return;
    running.current = true;
    const { key } = job;
    try {
      setUploads((u) => ({ ...u, [key]: { imageKey: job.imageKey, phase: "creating" } }));
      const out = await uploadCastImage(job.name, job.prepared, {
        characterLimit: me.limits.characters,
        alive: () => alive.current,
        onPhase: (phase) => alive.current && setUploads((u) => (u[key] ? { ...u, [key]: { ...u[key], phase } } : u)),
      });
      if (!alive.current) return;
      if (out.ok) {
        await chars.reload();
        updateCast(key, { source: "character", characterId: out.characterId, photoId: out.photoId });
      } else {
        // Refused (a bad photo, no free character slot): an AI portrait instead, and say why.
        updateCast(key, { source: "ai" });
        setNotices((n) => ({ ...n, [key]: { title: out.title, detail: out.detail } }));
      }
      setUploads((u) => without(u, key));
    } finally {
      running.current = false;
      if (alive.current) void pump();
    }
  }

  // ------------------------------------------------------------------ actions
  function goCast() {
    setError(null);
    // Images from the Write step: by file name, then in order of appearance, to characters with no picture choice yet.
    const taken = new Set(Object.values(imageFor));
    const free = defaults.filter((d) => !imageFor[d.key] && (!draft.cast[d.key]?.source || draft.cast[d.key]?.source === "upload")).map((d) => d.key);
    const map = mapImagesToCast(free, imgs.images.filter((i) => !taken.has(i.key)));
    setImageFor((cur) => ({ ...cur, ...map }));
    for (const [key, imageKey] of Object.entries(map)) {
      updateCast(key, { source: "upload" });
      if (!uploads[key]) enqueueUpload(key, imageKey, defaults.find((d) => d.key === key)?.name ?? key);
    }
    update({ step: "cast" });
    window.scrollTo({ top: 0 });
  }

  const nameOf = (key: string) => defaults.find((d) => d.key === key)?.name ?? key;

  function setSource(key: string, source: CastRowView["source"]) {
    setNotices((n) => without(n, key));
    updateCast(key, { source });
    if (source === "upload") {
      const taken = new Set(Object.entries(imageFor).filter(([k]) => k !== key).map(([, v]) => v));
      const pick = imageFor[key] ?? readyImages.find((i) => !taken.has(i.key))?.key;
      if (pick) {
        setImageFor((m) => ({ ...m, [key]: pick }));
        if (!uploads[key]) enqueueUpload(key, pick, nameOf(key));
      }
    }
  }

  function pickImage(key: string, imageKey: string) {
    const busy = uploads[key] && uploads[key].phase !== "waiting";
    if (!imageKey || busy) return;
    setNotices((n) => without(n, key));
    setImageFor((m) => ({ ...m, [key]: imageKey }));
    enqueueUpload(key, imageKey, nameOf(key));
  }

  function pickCharacter(key: string, characterId: string) {
    const ch = characters.find((c) => c.id === characterId);
    if (!ch?.readiness.referencePhotoId) return;
    updateCast(key, { source: "character", characterId: ch.id, photoId: ch.readiness.referencePhotoId });
  }

  async function makePortraits(keys: string[]) {
    const members = rows.filter((r) => keys.includes(r.key));
    if (members.length === 0) return;
    setError(null);
    setPortraitBusy((b) => [...b, ...keys]);
    try {
      const r = await api<{ packId: string; generations: Generation[] }>("/api/v1/videos/script/portraits", {
        method: "POST",
        headers: { "Idempotency-Key": crypto.randomUUID() },
        json: {
          cast: members.map((m) => ({ name: m.name, description: m.description.trim(), gender: m.gender })),
          ...(draft.style.trim() ? { style: draft.style.trim() } : {}),
        },
      });
      r.generations.forEach((g, i) => {
        qc.setQueryData(apiKey(genPath(g.id)), g);
        const key = members[i]?.key;
        if (key) updateCast(key, (c) => ({ source: "ai", portraits: [...c.portraits, g.id] }));
      });
      void reloadMe(); // the daily image count changed
    } catch (e) {
      setError(problemText(e));
    } finally {
      setPortraitBusy((b) => b.filter((k) => !keys.includes(k)));
    }
  }

  async function makeAll() {
    setMakingAll(true);
    try {
      await makePortraits(rows.filter((r) => r.source === "ai" && r.slot.kind === "empty").map((r) => r.key));
    } finally {
      setMakingAll(false);
    }
  }

  async function generate() {
    if (generating || rows.some((r) => !r.image)) return;
    setGenerating(true);
    setError(null);
    const body: ScriptRequest = {
      story: draft.story,
      cast: rows.map((r) => ({ key: r.key, description: r.description.trim(), gender: r.gender, voice: r.voice, image: r.image })),
      narrator: narratorVoice ? { voice: narratorVoice } : null,
      aspect: draft.aspect,
      model: draft.model,
      ...(draft.style.trim() ? { style: draft.style.trim() } : {}),
    };
    try {
      const video = await api<Video>("/api/v1/videos/script", { method: "POST", headers: { "Idempotency-Key": draft.submitKey }, json: body });
      clear();
      router.replace(`/videos/${video.id}`);
    } catch (e) {
      setError(problemText(e));
      renewSubmitKey(); // the next try is a new request (the refused one is replayed for this key)
      setGenerating(false);
    }
  }

  // ------------------------------------------------------------------ render
  const storyReady = draft.story.trim() !== "" && parsed.problems.length === 0 && story === draft.story;
  if (draft.step === "cast" && storyReady) {
    if (chars.loading && !chars.data) return <Skeleton className="h-96" testId="script-loading" />;
    return (
      <ScriptCast
        rows={rows}
        characters={usable.map((c) => ({ id: c.id, name: c.name }))}
        images={readyImages.map((i) => ({ key: i.key, name: i.name }))}
        narratorVoice={narratorVoice}
        offScreen={offScreen}
        onDescription={(key, description) => updateCast(key, { description })}
        onGender={(key, gender) =>
          updateCast(key, {
            gender,
            voice: voiceFor(gender, new Set(rows.filter((r) => r.key !== key).map((r) => r.voice)), narratorVoice),
          })
        }
        onVoice={(key, voice) => updateCast(key, { voice })}
        onSource={setSource}
        onPortrait={(key) => void makePortraits([key])}
        onPickCharacter={pickCharacter}
        onPickImage={pickImage}
        onNarratorVoice={(v) => update({ narratorVoice: v })}
        onMakeAll={() => void makeAll()}
        onBack={() => {
          setError(null);
          update({ step: "write" });
        }}
        onGenerate={() => void generate()}
        portraitBusy={portraitBusy}
        makingAll={makingAll}
        generating={generating}
        blocked={blocked}
        error={error}
        estimate={estimate ? estimateLine(estimate) : null}
      />
    );
  }
  return (
    <ScriptWriter
      values={{ story: draft.story, narrator: draft.narrator, aspect: draft.aspect, style: draft.style, model: draft.model }}
      onChange={(patch) => {
        setError(null);
        update(patch);
      }}
      images={imgs.images}
      onAddImages={imgs.add}
      onRemoveImage={(key) => {
        imgs.remove(key);
        setImageFor((m) => Object.fromEntries(Object.entries(m).filter(([, v]) => v !== key)));
        queue.current = queue.current.filter((j) => j.imageKey !== key);
        setUploads((u) => Object.fromEntries(Object.entries(u).filter(([, v]) => v.imageKey !== key || v.phase !== "waiting")));
      }}
      consent={consent}
      onConsentChange={setConsent}
      estimate={estimate}
      problems={draft.story.trim() === "" ? [] : parsed.problems}
      narratorLocked={narratorLocked && draft.story.trim() !== ""}
      onNext={goCast}
      error={error}
    />
  );
}
