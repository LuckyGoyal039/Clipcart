"use client";
import { ArrowRight, ImagePlus } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { cn } from "@/components/ds/_internal/cn";
import { Button } from "@/components/ds/button/button";
import { Card } from "@/components/ds/card/card";
import { ImageFrame } from "@/components/ds/image-frame/image-frame";
import { EndFramePicker, type EndFrameCandidates, type EndFrameChoice } from "./end-frame-picker";

export type EndFrameFieldProps = {
  source: { thumbnailUrl: string | null; label: string; loading?: boolean; id?: string | null };
  /** false (the engine has no end frames): only the start image shows, as in V2. */
  enabled: boolean;
  value: EndFrameChoice | null;
  onChange: (c: EndFrameChoice | null) => void;
  candidates: EndFrameCandidates;
  className?: string;
};

const EMPTY_CANDIDATES: EndFrameCandidates = {
  tab: "photos",
  onTabChange: () => {},
  items: [],
  loading: false,
  error: null,
  onRetry: () => {},
  hasMore: false,
  onLoadMore: () => {},
};
export { EMPTY_CANDIDATES };

/** Start -> End: the source image, and an optional end frame chosen from the character's other images. */
export function EndFrameField({ source, enabled, value, onChange, candidates, className }: EndFrameFieldProps) {
  const [open, setOpen] = useState(false);
  const { onOpen, ...list } = candidates;
  // After Remove, focus goes to the "Choose end frame" button that replaces the thumbnail (never lost to <body>).
  const chooseRef = useRef<HTMLButtonElement>(null);
  const refocus = useRef(false);
  useEffect(() => {
    if (refocus.current && !value) {
      refocus.current = false;
      chooseRef.current?.focus();
    }
  }, [value]);
  const openPicker = () => {
    onOpen?.();
    setOpen(true);
  };
  const start = (
    <figure className="min-w-0">
      <ImageFrame
        src={source.thumbnailUrl}
        alt={source.label}
        state={source.loading ? "loading" : source.thumbnailUrl ? "ready" : "empty"}
        aspect="square"
        testId="animate-source"
      />
      <figcaption className="mt-2 truncate text-caption text-muted">{enabled ? `Start · ${source.label}` : source.label}</figcaption>
    </figure>
  );
  if (!enabled) {
    return (
      <Card padding="sm" className={cn("h-fit", className)}>
        {start}
      </Card>
    );
  }
  return (
    <Card padding="sm" className={cn("h-fit space-y-3", className)}>
      <div className="grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-start gap-2">
        {start}
        <ArrowRight aria-hidden className="mt-[22%] h-5 w-5 text-muted" />
        <figure className="min-w-0" data-testid="animate-end-field">
          {value ? (
            <ImageFrame src={value.thumbnailUrl} alt={`End frame: ${value.label}`} state={value.thumbnailUrl ? "ready" : "empty"} aspect="square" testId="animate-end-thumb" />
          ) : (
            <button
              ref={chooseRef}
              type="button"
              onClick={openPicker}
              data-testid="animate-end-choose"
              className="grid aspect-square w-full place-items-center rounded-2xl border-2 border-dashed border-line-control px-2 text-center text-sm text-muted transition-colors duration-fast hover:border-accent hover:text-fg focus-ring"
            >
              <span className="flex flex-col items-center gap-1.5">
                <ImagePlus aria-hidden className="h-5 w-5" />
                Choose end frame
              </span>
            </button>
          )}
          <figcaption className="mt-2 flex flex-wrap items-center gap-1">
            {value ? (
              <>
                <Button variant="ghost" size="sm" onClick={openPicker} testId="animate-end-change">
                  Change
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    refocus.current = true;
                    onChange(null);
                  }}
                  testId="animate-end-remove"
                >
                  Remove
                </Button>
              </>
            ) : (
              <span className="truncate text-caption text-muted">End · optional</span>
            )}
          </figcaption>
        </figure>
      </div>
      <p className="text-caption text-muted">Optional. The clip moves on the start frame, then blends into the end frame.</p>
      <EndFramePicker {...list} open={open} onOpenChange={setOpen} excludeId={source.id ?? null} value={value} onPick={(c) => onChange(c)} />
    </Card>
  );
}
