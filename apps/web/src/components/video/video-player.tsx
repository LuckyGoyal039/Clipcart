"use client";
import { RotateCcw } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { cn } from "@/components/ds/_internal/cn";
import { Alert } from "@/components/ds/alert/alert";
import { Button } from "@/components/ds/button/button";

export type VideoPlayerProps = {
  url: string;
  poster?: string | null;
  width?: number | null;
  height?: number | null;
  /** Accessible name (the prompt; "Talking video" for a talking clip, whose script is the description). */
  label: string;
  /** id of the element that describes the clip (a talking video's transcript). */
  describedBy?: string;
  /**
   * Called from the error state's Retry. A presigned URL expires after 1 h: the page refetches the video and
   * passes a fresh `url`; the player then resumes at the same time.
   */
  onExpired?: () => void;
  className?: string;
};

/**
 * The finished clip. Never autoplays (egress), `preload="metadata"`, no `crossOrigin` (a presigned GET in
 * <video src> is a no-CORS media request, so the bucket needs no CORS rule for it).
 */
export function VideoPlayer({ url, poster, width, height, label, describedBy, onExpired, className }: VideoPlayerProps) {
  const ref = useRef<HTMLVideoElement>(null);
  const [failed, setFailed] = useState(false);
  const resumeAt = useRef(0);
  const lastUrl = useRef(url);

  useEffect(() => {
    if (lastUrl.current === url) return;
    lastUrl.current = url;
    setFailed(false); // a fresh URL: try again (the effect below restores the time)
  }, [url]);

  const onLoaded = () => {
    const v = ref.current;
    if (v && resumeAt.current > 0) {
      v.currentTime = resumeAt.current;
      resumeAt.current = 0;
    }
  };

  const ratio = width && height ? `${width} / ${height}` : "16 / 9";
  // Never taller than the screen: a portrait or square video at full column width needed scrolling to see it whole.
  // The width shrinks with the height cap, so the box keeps the video's exact aspect ratio.
  const fitWidth = `min(100%, calc((100dvh - 12rem) * ${ratio}))`;
  return (
    <div className={cn("space-y-2", className)}>
      <div className="relative mx-auto overflow-hidden rounded-panel bg-black shadow-raised ring-1 ring-line" style={{ aspectRatio: ratio, width: fitWidth }}>
        {!failed && (
          <video
            ref={ref}
            key={url}
            data-testid="video-player"
            src={url}
            poster={poster ?? undefined}
            controls
            playsInline
            preload="metadata"
            // One explicit Tab stop on the element itself (space/arrows drive the native controls in every browser).
            tabIndex={0}
            aria-label={label}
            aria-describedby={describedBy}
            width={width ?? undefined}
            height={height ?? undefined}
            onLoadedMetadata={onLoaded}
            onError={() => {
              resumeAt.current = ref.current?.currentTime ?? 0;
              setFailed(true);
            }}
            className="h-full w-full object-contain"
          />
        )}
        {failed && (
          <div className="absolute inset-0 grid place-items-center p-4">
            <Alert
              tone="bad"
              testId="video-error"
              title="The video could not be played"
              actions={
                onExpired ? (
                  <Button
                    size="sm"
                    variant="secondary"
                    leadingIcon={RotateCcw}
                    onClick={() => {
                      setFailed(false);
                      onExpired();
                    }}
                    testId="video-retry"
                  >
                    Try again
                  </Button>
                ) : undefined
              }
            >
              The link may have expired. Try again to load a fresh one.
            </Alert>
          </div>
        )}
      </div>
    </div>
  );
}
