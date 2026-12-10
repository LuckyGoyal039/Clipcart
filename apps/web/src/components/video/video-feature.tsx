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
/** Talking videos (V4): also needs TALKING_ENABLED (unset = off). Off outside the provider. */
const TalkingEnabled = createContext(false);

export function VideoFeatureProvider({ enabled, talking = false, children }: { enabled: boolean; talking?: boolean; children: ReactNode }) {
  return (
    <VideosEnabled.Provider value={enabled}>
      <TalkingEnabled.Provider value={enabled && talking}>{children}</TalkingEnabled.Provider>
    </VideosEnabled.Provider>
  );
}

export const useVideosEnabled = () => useContext(VideosEnabled);
export const useTalkingEnabled = () => useContext(TalkingEnabled);

/** Shown instead of the talking form while talking videos are off. */
export function TalkingOffNotice() {
  return (
    <Alert
      tone="warn"
      title="Talking videos are turned off"
      testId="talking-off"
      actions={
        <LinkButton href="/videos" variant="secondary" size="sm">
          See your videos
        </LinkButton>
      }
    >
      Making photos talk is turned off right now. Your existing videos stay available.
    </Alert>
  );
}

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
