"use client";
import { useParams, useRouter } from "next/navigation";
import { useState } from "react";
import { Breadcrumbs } from "@/components/ds/breadcrumbs/breadcrumbs";
import { Skeleton } from "@/components/ds/skeleton/skeleton";
import { notify } from "@/components/ds/toast/toast";
import { LoadError } from "@/components/load-error";
import { VideoDetail } from "@/components/video/video-detail";
import { useApi } from "@/hooks/use-api";
import { useLiveResource } from "@/hooks/use-live-resource";
import { api, toastError } from "@/lib/api";
import { isActiveVideo, type Video } from "@/lib/video-types";

/** The first n code points on one line (never half an emoji: slicing UTF-16 units could leave a lone surrogate; a
 * story video's prompt is the whole story, many lines long). */
const short = (s: string, n: number) => {
  const cps = [...s.replace(/\s+/g, " ").trim()];
  return cps.length > n ? `${cps.slice(0, n).join("")}…` : cps.join("");
};

export default function VideoPage() {
  const { videoId } = useParams<{ videoId: string }>();
  const { data, error, reload } = useApi<Video>(`/api/v1/videos/${videoId}`);
  if (error) return <LoadError error={error} onRetry={reload} />;
  if (!data)
    return (
      <div className="grid gap-8 lg:grid-cols-[minmax(0,1fr)_24rem]" aria-busy>
        <Skeleton shape="image" />
        <Skeleton className="h-96 w-full" />
      </div>
    );
  return <Live initial={data} />;
}

function Live({ initial }: { initial: Video }) {
  const router = useRouter();
  const [video, setVideo, refetch] = useLiveResource(initial, `/api/v1/videos/${initial.id}`, isActiveVideo);
  const [canceling, setCanceling] = useState(false);

  async function cancel() {
    setCanceling(true);
    try {
      setVideo(await api<Video>(`/api/v1/videos/${video.id}/cancel`, { method: "POST" }));
      notify.success("Canceled");
    } catch (e) {
      toastError(e);
      void refetch();
    } finally {
      setCanceling(false);
    }
  }

  async function remove() {
    try {
      await api(`/api/v1/videos/${video.id}`, { method: "DELETE" });
      notify.success("Video deleted");
      router.replace("/videos");
    } catch (e) {
      toastError(e);
    }
  }

  return (
    <div>
      <h1 className="sr-only">Video: {short(video.prompt, 80)}</h1>
      <Breadcrumbs className="mb-6 min-w-0" items={[{ label: "Videos", href: "/videos" }, { label: short(video.prompt, 48) }]} />
      <VideoDetail video={video} onCancel={cancel} canceling={canceling} onDelete={remove} onExpired={() => void refetch()} />
    </div>
  );
}
