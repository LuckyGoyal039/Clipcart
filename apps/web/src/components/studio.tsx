"use client";
import { ImageIcon } from "lucide-react";
import { useState } from "react";
import { Composer, defaultDraft, draftFrom, type ComposerDraft } from "@/components/composer";
import { GenerationCard } from "@/components/generation-card";
import { EmptyState, Skeleton } from "@/components/ui/misc";
import { useApi } from "@/hooks/use-api";
import { ApiProblem } from "@/lib/api";
import type { Character, Generation, Me, Page } from "@/lib/api-types";

/** Composer + feed of generations (newest first). Used by Create and the character page. */
export function Studio({ character, header }: { character: Character | null; header?: React.ReactNode }) {
  const [draft, setDraft] = useState<ComposerDraft>(defaultDraft);
  const { data: me, error: meError, reload: reloadMe } = useApi<Me>("/api/v1/me");
  const feedPath = `/api/v1/generations?limit=12${character ? `&characterId=${character.id}` : ""}`;
  const { data, setData, loading } = useApi<Page<Generation>>(feedPath);
  const items = data?.data ?? [];

  const existingReason = me && !me.generationEnabled ? "Generation is switched off right now" : me && !me.canGenerate ? "Your account is not on the invite list yet" : null;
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
  const disabledReason = existingReason ?? meReason ?? capReason;

  function prepend(g: Generation) {
    setData((d) => ({ data: [g, ...(d?.data ?? []).filter((x) => x.id !== g.id)], nextCursor: d?.nextCursor ?? null }));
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
  const reuse = (g: Generation) => {
    setDraft(draftFrom(g));
    window.scrollTo({ top: 0, behavior: "smooth" });
  };

  return (
    <div className="space-y-6">
      {header}
      <Composer character={character} draft={draft} onDraftChange={setDraft} onCreated={onCreated} onCreateError={onCreateError} disabledReason={disabledReason} />
      <section className="space-y-4" data-testid="generation-feed">
        {loading && !data ? (
          <Skeleton className="h-72 rounded-3xl" />
        ) : items.length === 0 ? (
          <EmptyState icon={<ImageIcon className="h-6 w-6" />} title="Nothing generated yet" body="Write a prompt above and press Generate. Your images and their face-match scores show up here." />
        ) : (
          items.map((g) => (
            <GenerationCard
              key={g.id}
              initial={g}
              onReuse={reuse}
              onRetry={(x) => setDraft(draftFrom(x, false))}
              onDeleted={(id) => setData((d) => d && { ...d, data: d.data.filter((x) => x.id !== id) })}
            />
          ))
        )}
      </section>
    </div>
  );
}
