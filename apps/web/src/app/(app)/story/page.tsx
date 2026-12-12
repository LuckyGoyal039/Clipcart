"use client";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { PageHeader } from "@/components/ds/page-header/page-header";
import { Skeleton } from "@/components/ds/skeleton/skeleton";
import { StoryBuilder, type StoryValues } from "@/components/video/story-builder";
import { problemText } from "@/components/video/use-video-source";
import { VideosOffNotice, useVideosEnabled } from "@/components/video/video-feature";
import { useApi } from "@/hooks/use-api";
import { useStoryImages } from "@/hooks/use-story-images";
import { api } from "@/lib/api";
import { DEFAULT_VIDEO_CAPABILITIES, type VideoCapabilities } from "@/lib/video-capabilities";
import type { Video } from "@/lib/video-types";

/** /story: join 2-6 of your character images into one video, with an optional voiceover (story mode). */
export default function StoryPage() {
  const on = useVideosEnabled();
  return (
    <div>
      <PageHeader
        title="Make a story"
        subtitle="Pick 2-6 images of your characters, say how each one moves, and get one video with smooth cuts."
        breadcrumbs={[{ label: "Videos", href: "/videos" }, { label: "Story" }]}
      />
      {on ? <Form /> : <VideosOffNotice />}
    </div>
  );
}

function Form() {
  const router = useRouter();
  // One key per form open: a double click or a retry returns the same video.
  const [idemKey] = useState(() => crypto.randomUUID());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const images = useStoryImages();
  // What the video engine can make: the camera menus offer only those (the API checks again).
  const caps = useApi<VideoCapabilities>("/api/v1/videos/capabilities");

  async function submit(v: StoryValues) {
    setBusy(true);
    setError(null);
    try {
      const video = await api<Video>("/api/v1/videos/story", { method: "POST", json: v, headers: { "Idempotency-Key": idemKey } });
      router.replace(`/videos/${video.id}`);
    } catch (e) {
      setError(problemText(e));
      setBusy(false);
    }
  }

  if (caps.loading && !caps.data && !caps.error) return <Skeleton className="h-96" testId="story-loading" />;
  return <StoryBuilder images={images} cameras={(caps.data ?? DEFAULT_VIDEO_CAPABILITIES).cameras} onSubmit={submit} busy={busy} error={error} />;
}
