"use client";
import { AlertTriangle, Images, Plus, Sparkles, UserRound } from "lucide-react";
import Link from "next/link";
import { useId, useState } from "react";
import { cn } from "@/components/ds/_internal/cn";
import { Avatar } from "@/components/ds/avatar/avatar";
import { Button, buttonVariants } from "@/components/ds/button/button";
import { EmptyState } from "@/components/ds/empty-state/empty-state";
import { LinkButton } from "@/components/ds/link-button/link-button";
import { RadioGroup } from "@/components/ds/radio-group/radio-group";
import { SegmentedControl } from "@/components/ds/segmented-control/segmented-control";
import { Select } from "@/components/ds/select/select";
import { Skeleton } from "@/components/ds/skeleton/skeleton";
import { GenerationCard } from "@/components/generation-card";
import { LoadError } from "@/components/load-error";
import { useApi } from "@/hooks/use-api";
import { ApiProblem, api, toastError } from "@/lib/api";
import type { Character, Generation, Me, Page } from "@/lib/api-types";
import { PACK_LAYOUTS } from "@/lib/pack-schemas";
import { LAYOUT_PRESETS } from "@/lib/ui-config/composer-fields";
import { PACK_ETA_TEXT, PACK_SIZE, PHOTO_PACKS } from "@/lib/ui-config/photo-packs";

const PACK_OPTIONS = PHOTO_PACKS.map((p) => ({
  value: p.id,
  label: p.name,
  description: (
    <>
      {p.description}
      <span className="mt-1 block text-muted">{p.scenes.map((s) => s.label).join(" · ")}</span>
    </>
  ),
  testId: `pack-option-${p.id}`,
}));

const LAYOUT_OPTIONS = LAYOUT_PRESETS.map((p, i) => ({ value: PACK_LAYOUTS[i], label: p.label, title: `${p.w}×${p.h}` }));

/** Create > Photoshoot pack: a saved character, a pack and a layout; one click queues one image per scene. */
export function PackPanel() {
  const chars = useApi<Page<Character>>("/api/v1/characters?limit=50");
  const { data: me, error: meError, reload: reloadMe } = useApi<Me>("/api/v1/me");
  const [characterId, setCharacterId] = useState<string | null>(null);
  const [packId, setPackId] = useState(PHOTO_PACKS[0].id);
  const [layout, setLayout] = useState(PACK_LAYOUTS[0]);
  const [submitting, setSubmitting] = useState(false);
  const [result, setResult] = useState<{ packId: string; generations: Generation[] } | null>(null);
  const layoutId = useId();

  if (chars.error && !chars.data) return <LoadError error={chars.error} onRetry={chars.reload} />;
  if (chars.loading && !chars.data) return <Skeleton className="h-64 w-full rounded-panel" />;
  const list = chars.data?.data ?? [];
  if (list.length === 0) {
    return (
      <EmptyState
        icon={UserRound}
        title="A pack needs a face"
        body="Packs put a saved character into every scene. Create one from a few photos first."
        action={<LinkButton href="/characters/new">Create a character</LinkButton>}
        testId="pack-no-characters"
      />
    );
  }
  const character = list.find((c) => c.id === characterId) ?? list[0];

  const imagesLeft = me ? Math.max(0, me.limits.imagesPerDay - me.usageToday.images) : null;
  const blocked =
    (me && !me.generationEnabled ? "Generation is switched off right now" : null) ??
    (me?.capacity && me.capacity.state !== "ok" ? me.capacity.message : null) ??
    (!me && !meError ? "Checking your daily limit…" : null) ??
    (imagesLeft != null && imagesLeft < PACK_SIZE
      ? imagesLeft <= 0
        ? "Daily image limit reached · resets 00:00 UTC"
        : `Only ${imagesLeft} image${imagesLeft === 1 ? "" : "s"} left today`
      : null) ??
    (character.readiness.canUseInstantId
      ? null
      : character.readiness.state === "analyzing"
        ? "Photos are still being checked"
        : "This character needs an accepted photo first");

  async function submit() {
    if (blocked || submitting) return;
    setSubmitting(true);
    try {
      const r = await api<{ packId: string; generations: Generation[] }>("/api/v1/packs", {
        method: "POST",
        headers: { "Idempotency-Key": crypto.randomUUID() },
        json: { characterId: character.id, packId, layout },
      });
      setResult(r);
      void reloadMe(); // usage changed: refresh the daily cap
    } catch (e) {
      toastError(e);
      if (e instanceof ApiProblem && e.status === 429) void reloadMe();
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="space-y-6" data-testid="pack-panel">
      <div className="space-y-5 rounded-panel border border-line bg-surface p-4 shadow-raised sm:p-5">
        <div className="space-y-2">
          <p aria-hidden className="text-label uppercase text-muted">
            Who&apos;s in it?
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <SegmentedControl
              label="Who's in it?"
              options={list.map((c) => ({
                value: c.id,
                label: (
                  <>
                    <Avatar name={c.name} src={c.coverPhotoUrl} size="xs" decorative />
                    <span className="max-w-40 truncate">{c.name}</span>
                  </>
                ),
                testId: "pack-character",
              }))}
              value={character.id}
              onValueChange={setCharacterId}
              shape="pill"
              size="md"
              slotProps={{ item: { className: "py-1 pl-1 pr-3" } }}
              testId="pack-character-picker"
            />
            <Link href="/characters/new" className={cn(buttonVariants({ variant: "ghost", size: "sm" }), "rounded-pill border border-dashed border-line-control")}>
              <Plus aria-hidden /> New
            </Link>
          </div>
        </div>

        <RadioGroup legend="Pack" options={PACK_OPTIONS} value={packId} onValueChange={setPackId} columns={3} testId="pack-picker" />

        <div className="flex flex-wrap items-center gap-x-6 gap-y-3 border-t border-line pt-4">
          <div className="flex items-center gap-2">
            <label htmlFor={layoutId} className="text-label uppercase text-muted">
              Layout
            </label>
            <Select id={layoutId} size="sm" options={LAYOUT_OPTIONS} value={layout} onChange={(e) => setLayout(e.target.value)} className="w-44" testId="pack-layout-select" />
          </div>
          <p className="text-caption text-muted" data-testid="pack-eta">
            {PACK_ETA_TEXT}
          </p>
          <div className="ml-auto flex min-w-0 flex-wrap items-center justify-end gap-3">
            {blocked && (
              <span className="flex min-w-0 items-center gap-1.5 text-caption text-warn" data-testid="pack-blocked">
                <AlertTriangle aria-hidden className="h-3.5 w-3.5 shrink-0" />
                <span>{blocked}</span>
              </span>
            )}
            <Button onClick={submit} disabled={Boolean(blocked) || submitting} loading={submitting} leadingIcon={Sparkles} testId="pack-submit">
              Make {PACK_SIZE} photos
            </Button>
          </div>
        </div>
      </div>

      {result && (
        <section aria-label="Your pack" className="space-y-4" data-testid="pack-results" data-pack-id={result.packId}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-h3">{result.generations[0]?.pack?.name ?? "Your pack"}</h2>
            <LinkButton href={`/gallery?pack=${result.packId}`} variant="ghost" size="sm" leadingIcon={Images} testId="pack-gallery-link">
              See the pack in Gallery
            </LinkButton>
          </div>
          {result.generations.map((g) => (
            <GenerationCard key={g.id} initial={g} />
          ))}
        </section>
      )}
    </div>
  );
}
