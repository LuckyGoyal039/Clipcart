"use client";
import { Images } from "lucide-react";
import { LinkButton } from "@/components/ds/link-button/link-button";
import { PageHeader } from "@/components/ds/page-header/page-header";
import { VideoList } from "@/components/video/video-list";

/** Every video of the user (the gallery's Videos view shows the same list). */
export default function VideosPage() {
  return (
    <div>
      <PageHeader
        title="Videos"
        subtitle="Short clips made from your images and photos."
        actions={
          <LinkButton href="/gallery" variant="secondary" leadingIcon={Images}>
            Gallery
          </LinkButton>
        }
      />
      <VideoList />
    </div>
  );
}
