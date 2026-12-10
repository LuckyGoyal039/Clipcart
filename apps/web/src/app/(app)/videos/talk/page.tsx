"use client";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useState } from "react";
import { PageHeader } from "@/components/ds/page-header/page-header";
import { Skeleton } from "@/components/ds/skeleton/skeleton";
import { TalkingForm, type TalkingValues } from "@/components/video/talking-form";
import { SourceNotice, VideoSourceLoader, problemText, readSource, type LoadedSource } from "@/components/video/use-video-source";
import { TalkingOffNotice, VideosOffNotice, useTalkingEnabled, useVideosEnabled } from "@/components/video/video-feature";
import { api } from "@/lib/api";
import type { Video } from "@/lib/video-types";

function Notice({ children }: { children: string }) {
  return (
    <SourceNotice title="Nothing to make talk" testId="talk-notice">
      {children}
    </SourceNotice>
  );
}

/** /videos/talk?generationId=…&imageId=… or ?characterId=…&photoId=… : make one image speak a script (V4). */
export default function TalkPage() {
  return (
    <div>
      <PageHeader
        title="Make it talk"
        subtitle="Give a still a voice: type what it says."
        breadcrumbs={[{ label: "Videos", href: "/videos" }, { label: "Make it talk" }]}
      />
      <Suspense fallback={<Skeleton className="h-96" />}>
        <FromQuery />
      </Suspense>
    </div>
  );
}

function FromQuery() {
  const source = readSource(useSearchParams());
  const videosOn = useVideosEnabled();
  const talkingOn = useTalkingEnabled();
  if (!videosOn) return <VideosOffNotice />;
  if (!talkingOn) return <TalkingOffNotice />;
  if (!source) {
    return <Notice>Pick an image from the gallery or an accepted photo of a character, then choose Make it talk.</Notice>;
  }
  return (
    <VideoSourceLoader
      source={source}
      notice={(text) => <Notice>{text}</Notice>}
      photoNotReady="Only photos that passed the face check can talk."
      render={(s) => <Form source={s} />}
    />
  );
}

function Form({ source }: { source: LoadedSource }) {
  const router = useRouter();
  // One key per form open: a double click or a retry returns the same video.
  const [idemKey] = useState(() => crypto.randomUUID());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(v: TalkingValues) {
    setBusy(true);
    setError(null);
    try {
      const video = await api<Video>("/api/v1/videos/talking", {
        method: "POST",
        json: { source: source.body, ...v },
        headers: { "Idempotency-Key": idemKey },
      });
      router.replace(`/videos/${video.id}`);
    } catch (e) {
      setError(problemText(e));
      setBusy(false);
    }
  }

  return <TalkingForm source={source.preview} onSubmit={submit} busy={busy} error={error} />;
}
