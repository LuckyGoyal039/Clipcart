"use client";
import { Images } from "lucide-react";
import { cn } from "@/components/ds/_internal/cn";
import { Alert } from "@/components/ds/alert/alert";
import { Button } from "@/components/ds/button/button";
import { Dialog } from "@/components/ds/dialog/dialog";
import { EmptyState } from "@/components/ds/empty-state/empty-state";
import { ImageFrame } from "@/components/ds/image-frame/image-frame";
import { LoadMore } from "@/components/ds/pagination/pagination";
import { SegmentedControl } from "@/components/ds/segmented-control/segmented-control";
import { Skeleton } from "@/components/ds/skeleton/skeleton";

/** An image the clip can end on (what the picker lists and the form sends, plus a thumbnail for the field). */
export type EndFrameChoice =
  | { kind: "generation_image"; imageId: string; thumbnailUrl: string | null; label: string }
  | { kind: "character_photo"; photoId: string; thumbnailUrl: string | null; label: string };

export type EndPickerTab = "photos" | "generated";

export const choiceId = (c: EndFrameChoice) => (c.kind === "generation_image" ? c.imageId : c.photoId);

/** The candidate list state, owned by the page (hooks/use-end-frame-candidates.ts). */
export type EndFrameCandidates = {
  tab: EndPickerTab;
  onTabChange: (t: EndPickerTab) => void;
  items: EndFrameChoice[];
  loading: boolean;
  error: string | null;
  onRetry: () => void;
  hasMore: boolean;
  loadingMore?: boolean;
  onLoadMore: () => void;
  /** Called when the picker opens (the list loads lazily, on the first open). */
  onOpen?: () => void;
};

export type EndFramePickerProps = Omit<EndFrameCandidates, "onOpen"> & {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The start image's id: never listed. */
  excludeId?: string | null;
  value: EndFrameChoice | null;
  onPick: (c: EndFrameChoice) => void;
  /** The dialog's words; the defaults are the end frame's (the ad page reuses the picker for its presenter). */
  title?: string;
  description?: string;
  emptyTitle?: string;
  emptyBody?: string;
};

const TABS = [
  { value: "photos" as const, label: "Photos", testId: "end-picker-tab-photos" },
  { value: "generated" as const, label: "Generated", testId: "end-picker-tab-generated" },
];

/** A dialog listing the character's other accepted photos and generated images; picking one closes it. */
export function EndFramePicker({
  open,
  onOpenChange,
  tab,
  onTabChange,
  items,
  loading,
  error,
  onRetry,
  hasMore,
  loadingMore,
  onLoadMore,
  excludeId,
  value,
  onPick,
  title = "Choose the end frame",
  description = "The clip moves on the start frame, then blends into this image.",
  emptyTitle = "Nothing to end on yet",
  emptyBody = "No other accepted photos or generated images of this character yet.",
}: EndFramePickerProps) {
  const shown = items.filter((c) => choiceId(c) !== excludeId);
  const picked = value ? choiceId(value) : null;
  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      size="lg"
      title={title}
      description={description}
      testId="end-picker"
    >
      <div className="space-y-4">
        <SegmentedControl label="Show" variant="track" options={TABS} value={tab} onValueChange={onTabChange} testId="end-picker-tab" />
        <div className="max-h-[60dvh] overflow-y-auto pr-1" aria-busy={loading || undefined} data-testid="end-picker-list">
          {error ? (
            <Alert
              tone="bad"
              title="Could not load the images"
              testId="end-picker-error"
              actions={
                <Button variant="secondary" size="sm" onClick={onRetry} testId="end-picker-retry">
                  Try again
                </Button>
              }
            >
              {error}
            </Alert>
          ) : loading ? (
            <div className="grid grid-cols-3 gap-2 sm:grid-cols-4 md:grid-cols-5">
              {Array.from({ length: 10 }, (_, i) => (
                <Skeleton key={i} className="aspect-square w-full rounded-xl" />
              ))}
            </div>
          ) : shown.length === 0 ? (
            <EmptyState
              icon={Images}
              size="sm"
              title={emptyTitle}
              body={emptyBody}
              testId="end-picker-empty"
            />
          ) : (
            <ul className="grid grid-cols-3 gap-2 sm:grid-cols-4 md:grid-cols-5">
              {shown.map((c) => {
                const id = choiceId(c);
                const on = id === picked;
                return (
                  <li key={`${c.kind}:${id}`}>
                    <button
                      type="button"
                      aria-pressed={on}
                      aria-label={c.label}
                      data-testid="end-picker-item"
                      data-kind={c.kind}
                      data-id={id}
                      onClick={() => {
                        onPick(c);
                        onOpenChange(false);
                      }}
                      className={cn(
                        "block w-full rounded-xl p-0.5 ring-2 ring-transparent transition-shadow duration-fast hover:ring-line-control focus-ring",
                        on && "ring-accent",
                      )}
                    >
                      <ImageFrame src={c.thumbnailUrl} alt="" state={c.thumbnailUrl ? "ready" : "empty"} aspect="square" radius="md" loading="lazy" />
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
        {!error && !loading && shown.length > 0 && (
          <LoadMore shown={shown.length} hasMore={hasMore} loading={loadingMore} onLoadMore={onLoadMore} noun="images" testId="end-picker-more" />
        )}
      </div>
    </Dialog>
  );
}
