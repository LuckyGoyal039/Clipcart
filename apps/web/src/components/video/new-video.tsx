"use client";
import { PageHeader } from "@/components/ds/page-header/page-header";
import { ScriptStudio } from "./script-studio";
import { VideosOffNotice, useVideosEnabled } from "./video-feature";

/** The /videos/new page body: the header, then the story form (or the "videos are off" notice). */
export function NewVideo() {
  const on = useVideosEnabled();
  return (
    <div>
      <PageHeader
        title="New video"
        subtitle="Paste a story. Every character gets a face and a voice, and you get one video of up to 12 minutes with moving lips."
        breadcrumbs={[{ label: "Videos", href: "/videos" }, { label: "New video" }]}
      />
      {on ? <ScriptStudio /> : <VideosOffNotice />}
    </div>
  );
}
