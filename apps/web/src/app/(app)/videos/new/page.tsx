"use client";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useState } from "react";
import { PageHeader } from "@/components/ds/page-header/page-header";
import { Skeleton } from "@/components/ds/skeleton/skeleton";
import { AnimateForm, type AnimateValues } from "@/components/video/animate-form";
import { SourceNotice, VideoSourceLoader, problemText, readSource, type LoadedSource } from "@/components/video/use-video-source";
import { VideosOffNotice, useVideosEnabled } from "@/components/video/video-feature";
import { api } from "@/lib/api";
import { DEFAULT_PHOTO_PROMPT, VIDEO_PROMPT_MAX } from "@/lib/video-schemas";
import type { Video } from "@/lib/video-types";

const clip = (s: string) => [...s].slice(0, VIDEO_PROMPT_MAX).join("");

function Notice({ children }: { children: string }) {
  return (
    <SourceNotice title="Nothing to animate" testId="animate-notice">
      {children}
    </SourceNotice>
  );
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
  return (
    <VideoSourceLoader
      source={source}
      notice={(text) => <Notice>{text}</Notice>}
      photoNotReady="Only photos that passed the face check can be animated."
      render={(s) => <Form key={s.ready ? "ready" : "loading"} source={s} />}
    />
  );
}

function Form({ source }: { source: LoadedSource }) {
  const router = useRouter();
  // One key per form open: a double click or a retry returns the same video.
  const [idemKey] = useState(() => crypto.randomUUID());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const prompt = source.body.kind === "generation_image" ? (source.generationPrompt ? clip(source.generationPrompt) : "") : DEFAULT_PHOTO_PROMPT;

  async function submit(v: AnimateValues) {
    setBusy(true);
    setError(null);
    try {
      const video = await api<Video>("/api/v1/videos", { method: "POST", json: { source: source.body, ...v }, headers: { "Idempotency-Key": idemKey } });
      router.replace(`/videos/${video.id}`);
    } catch (e) {
      setError(problemText(e));
      setBusy(false);
    }
  }

  return <AnimateForm source={source.preview} defaults={{ prompt }} onSubmit={submit} busy={busy} error={error} />;
}
