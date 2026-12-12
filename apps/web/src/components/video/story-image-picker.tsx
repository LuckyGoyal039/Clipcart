"use client";
import { Images } from "lucide-react";
import { cn } from "@/components/ds/_internal/cn";
import { Alert } from "@/components/ds/alert/alert";
import { Button } from "@/components/ds/button/button";
import { Dialog } from "@/components/ds/dialog/dialog";
import { EmptyState } from "@/components/ds/empty-state/empty-state";
import { ImageFrame } from "@/components/ds/image-frame/image-frame";
import { LinkButton } from "@/components/ds/link-button/link-button";
import { LoadMore } from "@/components/ds/pagination/pagination";
import { Skeleton } from "@/components/ds/skeleton/skeleton";

/** One generated image a scene can use (what the picker lists and the form sends, plus a thumbnail). */
export type StoryImageChoice = { imageId: string; generationId: string; thumbnailUrl: string | null; label: string };

/** The picker's list state, owned by the page (hooks/use-story-images.ts). */
export type StoryImageCandidates = {
  items: StoryImageChoice[];
  loading: boolean;
  error: string | null;
  onRetry: () => void;
  hasMore: boolean;
  loadingMore?: boolean;
  onLoadMore: () => void;
  /** Called when the picker opens (the list loads lazily, on the first open). */
  onOpen?: () => void;
};

export type StoryImagePickerProps = Omit<StoryImageCandidates, "onOpen"> & {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Which scene is being picked for (1-based), for the title. */
  scene: number;
  value: StoryImageChoice | null;
  onPick: (c: StoryImageChoice) => void;
};

/** A dialog listing the user's generated images of their characters; picking one closes it. */
export function StoryImagePicker({ open, onOpenChange, scene, items, loading, error, onRetry, hasMore, loadingMore, onLoadMore, value, onPick }: StoryImagePickerProps) {
  const picked = value?.imageId ?? null;
  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      size="lg"
      title={`Choose the image for scene ${scene}`}
      description="Images you made of one of your characters."
      testId="story-picker"
    >
      <div className="space-y-4">
        <div className="max-h-[60dvh] overflow-y-auto pr-1" aria-busy={loading || undefined} data-testid="story-picker-list">
          {error ? (
            <Alert
              tone="bad"
              title="Could not load the images"
              testId="story-picker-error"
              actions={
                <Button variant="secondary" size="sm" onClick={onRetry} testId="story-picker-retry">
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
          ) : items.length === 0 ? (
            <EmptyState
              icon={Images}
              size="sm"
              title="No images of a character yet"
              body="Make a few images of one of your characters first, then come back to build a story."
              action={
                <LinkButton href="/create" variant="secondary" size="sm">
                  Make images
                </LinkButton>
              }
              testId="story-picker-empty"
            />
          ) : (
            <ul className="grid grid-cols-3 gap-2 sm:grid-cols-4 md:grid-cols-5">
              {items.map((c) => {
                const on = c.imageId === picked;
                return (
                  <li key={c.imageId}>
                    <button
                      type="button"
                      aria-pressed={on}
                      aria-label={c.label}
                      title={c.label}
                      data-testid="story-picker-item"
                      data-id={c.imageId}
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
        {!error && !loading && items.length > 0 && (
          <LoadMore shown={items.length} hasMore={hasMore} loading={loadingMore} onLoadMore={onLoadMore} noun="images" testId="story-picker-more" />
        )}
      </div>
    </Dialog>
  );
}
