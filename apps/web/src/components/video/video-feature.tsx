"use client";
import { createContext, useContext, type ReactNode } from "react";
import { Alert } from "@/components/ds/alert/alert";
import { LinkButton } from "@/components/ds/link-button/link-button";

/**
 * Whether making videos is switched on (server env VIDEO_ENABLED and GENERATION_ENABLED). The (app) layout, a server
 * component, reads the env and passes only this boolean down, so no other env value reaches the browser. Off by
 * default: a screen outside the provider never offers Animate.
 */
const VideosEnabled = createContext(false);

export function VideoFeatureProvider({ enabled, children }: { enabled: boolean; children: ReactNode }) {
  return <VideosEnabled.Provider value={enabled}>{children}</VideosEnabled.Provider>;
}

export const useVideosEnabled = () => useContext(VideosEnabled);

/** Shown instead of the Animate form while videos are off, before anything is filled in. */
export function VideosOffNotice() {
  return (
    <Alert
      tone="warn"
      title="Videos are turned off"
      testId="videos-off"
      actions={
        <LinkButton href="/videos" variant="secondary" size="sm">
          See your videos
        </LinkButton>
      }
    >
      Making videos is turned off right now. Your existing videos stay available.
    </Alert>
  );
}
