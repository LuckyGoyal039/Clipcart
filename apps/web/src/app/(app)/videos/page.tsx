"use client";
import { Images, Megaphone } from "lucide-react";
import { LinkButton } from "@/components/ds/link-button/link-button";
import { PageHeader } from "@/components/ds/page-header/page-header";
import { useTalkingEnabled } from "@/components/video/video-feature";
import { VideoList } from "@/components/video/video-list";

/** Every video of the user (the gallery's Videos view shows the same list). */
export default function VideosPage() {
  const talkingOn = useTalkingEnabled();
  return (
    <div>
      <PageHeader
        title="Videos"
        subtitle="Short clips made from your images and photos."
        actions={
          <>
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
