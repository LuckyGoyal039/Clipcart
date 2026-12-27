"use client";
import { Images, Megaphone, Plus } from "lucide-react";
import { LinkButton } from "@/components/ds/link-button/link-button";
import { PageHeader } from "@/components/ds/page-header/page-header";
import { useTalkingEnabled, useVideosEnabled } from "@/components/video/video-feature";
import { VideoList } from "@/components/video/video-list";

/** Every video of the user (the gallery's Videos view shows the same list), and "New video" (a video from a story). */
export default function VideosPage() {
  const videosOn = useVideosEnabled();
  const talkingOn = useTalkingEnabled();
  return (
    <div>
      <PageHeader
        title="Videos"
        subtitle="Whole videos made from your stories, and short clips made from your images and photos."
        actions={
          <>
            {videosOn && (
              <LinkButton href="/videos/new" leadingIcon={Plus} testId="videos-new">
                New video
              </LinkButton>
            )}
            {talkingOn && (
              <LinkButton href="/ad" variant="secondary" leadingIcon={Megaphone} testId="videos-create-ad">
                Create an ad
              </LinkButton>
            )}
            <LinkButton href="/gallery" variant="secondary" leadingIcon={Images}>
              Gallery
            </LinkButton>
          </>
        }
      />
      <VideoList />
    </div>
  );
}
