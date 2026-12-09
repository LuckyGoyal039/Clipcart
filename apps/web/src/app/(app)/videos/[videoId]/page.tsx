"use client";
import { useParams, useRouter } from "next/navigation";
import { useState } from "react";
import { PageHeader } from "@/components/ds/page-header/page-header";
import { Skeleton } from "@/components/ds/skeleton/skeleton";
import { notify } from "@/components/ds/toast/toast";
import { VideoDetail, VideoLoadError } from "@/components/video/video-detail";
import { useApi } from "@/hooks/use-api";
import { useLiveResource } from "@/hooks/use-live-resource";
import { api, ApiProblem } from "@/lib/api";
import { isActiveVideo, type Video } from "@/lib/video-types";

const problemText = (e: unknown) => (e instanceof ApiProblem ? `${e.problem.detail ?? e.problem.title} (${e.code})` : String(e));

export default function VideoPage() {
  const { videoId } = useParams<{ videoId: string }>();
  const { data, error, reload } = useApi<Video>(`/api/v1/videos/${videoId}`);
  return (
    <div>
      <PageHeader title="Video" breadcrumbs={[{ label: "Videos", href: "/videos" }, { label: "Video" }]} />
      {error ? (
        <VideoLoadError message={problemText(error)} onRetry={() => void reload()} />
      ) : !data ? (
        <div className="grid gap-6 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
          <Skeleton className="aspect-video" />
          <Skeleton className="h-72" />
        </div>
      ) : (
        <Live initial={data} />
      )}
    </div>
  );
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
      notify.error("Could not cancel", { description: problemText(e) });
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
      notify.error("Could not delete", { description: problemText(e) });
    }
  }

  return <VideoDetail video={video} onCancel={cancel} canceling={canceling} onDelete={remove} onExpired={() => void refetch()} />;
}
