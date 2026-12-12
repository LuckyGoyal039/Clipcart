"use client";
import { ImageIcon } from "lucide-react";
import { useRef, useState } from "react";
import { cn } from "@/components/ds/_internal/cn";
import { EmptyState } from "@/components/ds/empty-state/empty-state";
import { Skeleton, SkeletonText } from "@/components/ds/skeleton/skeleton";
import { Composer, defaultDraft, draftFrom, type ComposerDraft } from "@/components/composer";
import { GenerationCard } from "@/components/generation-card";
import { LoadError } from "@/components/load-error";
import { useApi } from "@/hooks/use-api";
import { ApiProblem } from "@/lib/api";
import type { Character, Generation, Me, Page } from "@/lib/api-types";
import type { Subject } from "@/lib/ui-config/composer-fields";

const SAMPLE_PROMPTS = [
  "studio portrait, soft window light, 85mm photo",
  "reading in a sunlit library, warm tones",
  "on a rooftop garden at sunset, candid photo",
];

/**
 * Composer + feed of generations (newest first). Used by Create and the character page.
 * `rail`: from 1280px the composer (and `header`) sit in a sticky left rail next to the feed.
 * `subject`: who is in the image (Create's "Who's in it?"); nobody and one photo show every generation.
 */
export function Studio({
  character,
  subject = "character",
  onQuickCharacter,
  header,
  layout = "stack",
}: {
  character: Character | null;
  subject?: Subject;
  onQuickCharacter?: (c: Character) => void;
  header?: React.ReactNode;
  layout?: "stack" | "rail";
}) {
  const [draft, setDraft] = useState<ComposerDraft>(defaultDraft);
  const feedRef = useRef<HTMLElement>(null);
  const { data: me, error: meError, reload: reloadMe } = useApi<Me>("/api/v1/me");
  const feedPath = `/api/v1/generations?limit=12${character ? `&characterId=${character.id}` : ""}`;
  const { data, setData, loading, error, reload } = useApi<Page<Generation>>(feedPath);
  // Generations made here stay on top even when the feed's first load lands after the create
  // (that response would otherwise replace the list and drop them until a reload).
  const [created, setCreated] = useState<Generation[]>([]);
  const mine = created.filter((g) => !character || g.characterId === character.id);
  const items = [...mine, ...(data?.data ?? []).filter((x) => !mine.some((g) => g.id === x.id))];

  const existingReason = me && !me.generationEnabled ? "Generation is switched off right now" : null;
  // Daily image cap (same numbers the API enforces), so Generate is disabled before a 429.
  const imagesLeft = me ? Math.max(0, me.limits.imagesPerDay - me.usageToday.images) : null;
  const capReason =
    imagesLeft == null
      ? null
      : imagesLeft <= 0
        ? "Daily image limit reached · resets 00:00 UTC"
        : draft.numImages > imagesLeft
          ? `Only ${imagesLeft} image${imagesLeft === 1 ? "" : "s"} left today`
          : null;
  // Until /me has answered, the cap is unknown: keep Generate off (the API enforces it either way,
  // so a failed /me does not block generating).
  const meReason = !me && !meError ? "Checking your daily limit…" : null;
  // The cloud gate (owner pause, cloud GPU unavailable, daily / monthly budget): same rule as the API.
  const capacityReason = me?.capacity && me.capacity.state !== "ok" ? me.capacity.message : null;
  const disabledReason = existingReason ?? capacityReason ?? meReason ?? capReason;

  function prepend(g: Generation) {
    setCreated((c) => [g, ...c.filter((x) => x.id !== g.id)]);
    window.scrollTo({ top: 0, behavior: "smooth" });
  }
  function onCreated(g: Generation) {
    prepend(g);
    void reloadMe(); // usage changed: refresh the daily cap
  }
  function onCreateError(e: unknown) {
    // A 429 means usage or the queue changed elsewhere (another tab): refresh the numbers.
    if (e instanceof ApiProblem && e.status === 429) void reloadMe();
  }
  // "Make another like this": the same prompt and settings with a new random seed.
  const reuse = (g: Generation) => {
    setDraft(draftFrom(g, false));
    window.scrollTo({ top: 0, behavior: "smooth" });
  };

  const rail = layout === "rail";
  return (
    <div className={cn("gap-6", rail ? "grid xl:grid-cols-[minmax(0,26rem)_minmax(0,1fr)] xl:items-start" : "flex flex-col")}>
      {/* The stuck rail never grows past the viewport: it scrolls inside, so Generate stays reachable. */}
      <div className={cn("space-y-4", rail && "xl:sticky xl:top-6 xl:-m-1 xl:max-h-[calc(100dvh-3rem)] xl:overflow-y-auto xl:p-1")}>
        {header}
        <Composer
          character={character}
          subject={subject}
          onQuickCharacter={onQuickCharacter}
          draft={draft} onDraftChange={setDraft} onCreated={onCreated} onCreateError={onCreateError} disabledReason={disabledReason} />
      </div>
      <section ref={feedRef} tabIndex={-1} aria-label="Your generations" className="min-w-0 space-y-4 focus:outline-none" data-testid="generation-feed">
        {error ? (
          <LoadError error={error} onRetry={reload} />
        ) : loading && mine.length === 0 ? (
          // Also while switching characters on /create: never show the previous character's feed.
          <div className="grid gap-4 rounded-card border border-line bg-surface p-4 sm:grid-cols-[minmax(0,16rem)_minmax(0,1fr)]" aria-busy>
            <Skeleton shape="image" />
            <SkeletonText lines={4} />
          </div>
        ) : items.length === 0 ? (
          <EmptyState
            icon={ImageIcon}
            title="Nothing generated yet"
            body="Write a prompt and press Generate, or start from one of these. Your images and their face-match scores show up here."
            suggestions={SAMPLE_PROMPTS.map((p) => ({ label: p, onClick: () => setDraft((d) => ({ ...d, prompt: p })) }))}
          />
        ) : (
          items.map((g) => (
            <GenerationCard
              key={g.id}
              initial={g}
              onReuse={reuse}
              onRetry={(x) => setDraft(draftFrom(x, false))}
              onDeleted={(id) => {
                setData((d) => d && { ...d, data: d.data.filter((x) => x.id !== id) });
                setCreated((c) => c.filter((x) => x.id !== id));
                // The deleted card took the focused button with it: keep keyboard users in the feed.
                // (after the confirm dialog has closed and tried to restore focus to the removed trigger)
                window.setTimeout(() => feedRef.current?.focus(), 50);
              }}
            />
          ))
        )}
      </section>
    </div>
  );
}
