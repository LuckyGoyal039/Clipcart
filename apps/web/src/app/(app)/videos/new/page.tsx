"use client";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useState } from "react";
import { PageHeader } from "@/components/ds/page-header/page-header";
import { Skeleton } from "@/components/ds/skeleton/skeleton";
import { Alert } from "@/components/ds/alert/alert";
import { LoadError } from "@/components/load-error";
import { AnimateForm, type AnimateValues } from "@/components/video/animate-form";
import { VideosOffNotice, useVideosEnabled } from "@/components/video/video-feature";
import { useApi } from "@/hooks/use-api";
import { api, ApiProblem } from "@/lib/api";
import type { Generation, Me, Photo } from "@/lib/api-types";
import { DEFAULT_PHOTO_PROMPT, VIDEO_PROMPT_MAX } from "@/lib/video-schemas";
import type { Video } from "@/lib/video-types";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const problemText = (e: unknown) => (e instanceof ApiProblem ? `${e.problem.detail ?? e.problem.title} (${e.code})` : String(e));
const clip = (s: string) => [...s].slice(0, VIDEO_PROMPT_MAX).join("");

type Source =
  | { kind: "generation_image"; generationId: string; imageId: string }
  | { kind: "character_photo"; characterId: string; photoId: string };

function Notice({ children }: { children: string }) {
  return (
    <Alert tone="warn" title="Nothing to animate" testId="animate-notice">
      {children}
    </Alert>
  );
}

function readSource(q: URLSearchParams): Source | null {
  const g = q.get("generationId"), i = q.get("imageId"), c = q.get("characterId"), p = q.get("photoId");
  if (g && i && UUID.test(g) && UUID.test(i)) return { kind: "generation_image", generationId: g, imageId: i };
  if (c && p && UUID.test(c) && UUID.test(p)) return { kind: "character_photo", characterId: c, photoId: p };
  return null;
}

/** /videos/new?generationId=…&imageId=… or ?characterId=…&photoId=… : animate one image. */
export default function NewVideoPage() {
  return (
    <div>
      <PageHeader title="Animate" subtitle="Turn one still into a short clip." breadcrumbs={[{ label: "Videos", href: "/videos" }, { label: "Animate" }]} />
      <Suspense fallback={<Skeleton className="h-96" />}>
        <FromQuery />
      </Suspense>
    </div>
  );
}

function FromQuery() {
  const source = readSource(useSearchParams());
  // Videos switched off: say so before anything is filled in (no form, no source fetch).
  if (!useVideosEnabled()) return <VideosOffNotice />;
  if (!source) {
    return <Notice>Pick an image from the gallery or an accepted photo of a character, then choose Animate.</Notice>;
  }
  return source.kind === "generation_image" ? <FromGeneration source={source} /> : <FromPhoto source={source} />;
}

function FromGeneration({ source }: { source: Extract<Source, { kind: "generation_image" }> }) {
  const { data, error, reload } = useApi<Generation>(`/api/v1/generations/${source.generationId}`);
  if (error) return <LoadError error={error} onRetry={reload} />;
  const img = data?.images.find((x) => x.id === source.imageId);
  if (data && !img) return <Notice>This image does not exist (any more).</Notice>;
  return (
    <Form
      key={data ? "ready" : "loading"}
      body={{ kind: "generation_image", imageId: source.imageId }}
      preview={{ thumbnailUrl: img?.thumbnailUrl ?? null, label: data ? `Image ${img!.position + 1} of “${data.prompt}”` : "Loading the image", loading: !data }}
      prompt={data ? clip(data.prompt) : ""}
    />
  );
}

function FromPhoto({ source }: { source: Extract<Source, { kind: "character_photo" }> }) {
  const { data, error, reload } = useApi<{ data: Photo[] }>(`/api/v1/characters/${source.characterId}/photos`);
  if (error) return <LoadError error={error} onRetry={reload} />;
  const photo = data?.data.find((p) => p.id === source.photoId);
  if (data && !photo) return <Notice>This photo does not exist (any more).</Notice>;
  if (photo && photo.status !== "accepted") return <Notice>Only photos that passed the face check can be animated.</Notice>;
  return (
    <Form
      key={data ? "ready" : "loading"}
      body={{ kind: "character_photo", photoId: source.photoId }}
      preview={{ thumbnailUrl: photo?.thumbnailUrl ?? null, label: data ? "Character photo" : "Loading the photo", loading: !data }}
      prompt={DEFAULT_PHOTO_PROMPT}
    />
  );
}

function Form({ body, preview, prompt }: { body: Record<string, string>; preview: { thumbnailUrl: string | null; label: string; loading: boolean }; prompt: string }) {
  const router = useRouter();
  // One key per form open: a double click or a retry returns the same video.
  const [idemKey] = useState(() => crypto.randomUUID());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The cloud gate (owner's pause, budget used up, cloud GPU unavailable): Animate is off with the reason BEFORE
  // the form is filled, the same rule as POST /videos. A failed /me does not block (the API enforces it anyway).
  const { data: me } = useApi<Me>("/api/v1/me");
  const blockedReason = me?.capacity && me.capacity.state !== "ok" ? me.capacity.message : null;

  async function submit(v: AnimateValues) {
    setBusy(true);
    setError(null);
    try {
      const video = await api<Video>("/api/v1/videos", { method: "POST", json: { source: body, ...v }, headers: { "Idempotency-Key": idemKey } });
      router.replace(`/videos/${video.id}`);
    } catch (e) {
      setError(problemText(e));
      setBusy(false);
    }
  }

  return <AnimateForm source={preview} defaults={{ prompt }} onSubmit={submit} busy={busy} error={error} blockedReason={blockedReason} />;
}
