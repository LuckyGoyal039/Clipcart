"use client";
import { useRouter, useSearchParams } from "next/navigation";
import { useState } from "react";
import { SignUpNotice, useGuest } from "@/components/guest";
import { TalkingForm, type TalkingValues } from "@/components/video/talking-form";
import { ChangeSource, SourcePicker } from "@/components/video/source-picker";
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

/**
 * Create > Talking (also where /videos/talk?… redirects): make one image speak a script (V4), read from the query
 * (?generationId=…&imageId=… or ?characterId=…&photoId=…). No source yet: pick one from your images.
 */
export function TalkPanel() {
  const source = readSource(useSearchParams());
  const videosOn = useVideosEnabled();
  const talkingOn = useTalkingEnabled();
  const guest = useGuest();
  if (!videosOn) return <VideosOffNotice />;
  if (!talkingOn) return <TalkingOffNotice />;
  if (guest) return <SignUpNotice what="make photos talk" />;
  if (!source) return <SourcePicker tab="talking" verb="make talk" />;
  return (
    <div className="space-y-3">
      <ChangeSource tab="talking" />
      <VideoSourceLoader
        key={source.kind === "generation_image" ? source.imageId : source.photoId}
        source={source}
        notice={(text) => <Notice>{text}</Notice>}
        photoNotReady="Only photos that passed the face check can talk."
        render={(s) => <Form source={s} />}
      />
    </div>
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
