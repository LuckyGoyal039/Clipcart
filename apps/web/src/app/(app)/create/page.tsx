"use client";
import { Ban, ImagePlus, Plus } from "lucide-react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, type ReactNode } from "react";
import { Avatar } from "@/components/ds/avatar/avatar";
import { buttonVariants } from "@/components/ds/button/button";
import { cn } from "@/components/ds/_internal/cn";
import { PageHeader } from "@/components/ds/page-header/page-header";
import { SegmentedControl } from "@/components/ds/segmented-control/segmented-control";
import { Skeleton } from "@/components/ds/skeleton/skeleton";
import { Tabs } from "@/components/ds/tabs/tabs";
import { LoadError } from "@/components/load-error";
import { PackPanel } from "@/components/pack-panel";
import { Studio } from "@/components/studio";
import { AnimatePanel } from "@/components/video/animate-panel";
import { TalkPanel } from "@/components/video/talk-panel";
import { useTalkingEnabled, useVideosEnabled } from "@/components/video/video-feature";
import { useApi } from "@/hooks/use-api";
import type { Character, Page } from "@/lib/api-types";
import { WHO_CHOICES, type Subject } from "@/lib/ui-config/composer-fields";
import { createTabs } from "@/lib/ui-config/create-tabs";

const WHO_ICON = { nobody: Ban, photo: ImagePlus } as const;

/** Create > Image: "Who's in it?" (nobody, one photo, or a saved character), the composer and the feed. */
function ImagePanel() {
  const router = useRouter();
  const params = useSearchParams();
  const { data, setData, loading, error, reload } = useApi<Page<Character>>("/api/v1/characters?limit=50");
  const list = data?.data ?? [];
  const who = params.get("who");
  const picked = list.find((c) => c.id === params.get("character")) ?? null;
  // ?who=nobody|photo, else ?character=<id>, else the first character, else nobody.
  const subject: Subject = who === "nobody" || who === "photo" ? who : (picked ?? list[0]) ? "character" : "nobody";
  const selected = subject === "character" ? (picked ?? list[0] ?? null) : null;
  const value = subject === "character" ? selected?.id : subject;

  if (error && !data) return <LoadError error={error} onRetry={reload} />;
  if (loading && !data) return <Skeleton className="h-64 w-full rounded-panel" />;

  const go = (v: string) => {
    const q = v === "nobody" || v === "photo" ? `who=${v}` : `character=${v}`;
    router.replace(`/create?${q}`, { scroll: false });
  };

  return (
    // Not keyed by character: a remount would drop keyboard focus from the picker (arrow keys switch characters).
    <Studio
      character={selected}
      subject={subject}
      onQuickCharacter={(c) => {
        // The photo passed: it is a character now. Show it in the picker and select it.
        setData((d) => d && { ...d, data: [c, ...d.data.filter((x) => x.id !== c.id)] });
        go(c.id);
      }}
      layout="rail"
      header={
        <div className="space-y-2">
          <p aria-hidden className="text-label uppercase text-muted">
            Who&apos;s in it?
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <SegmentedControl
              label="Who's in it?"
              options={[
                ...WHO_CHOICES.map((w) => {
                  const Icon = WHO_ICON[w.value];
                  return {
                    value: w.value,
                    label: (
                      <>
                        <Icon aria-hidden className="ml-1" />
                        {w.label}
                      </>
                    ),
                    testId: w.testId,
                  };
                }),
                ...list.map((c) => ({
                  value: c.id,
                  label: (
                    <>
                      <Avatar name={c.name} src={c.coverPhotoUrl} size="xs" decorative />
                      <span className="max-w-40 truncate">{c.name}</span>
                    </>
                  ),
                  testId: "character-chip",
                })),
              ]}
              value={value}
              onValueChange={go}
              shape="pill"
              size="md"
              slotProps={{ item: { className: "py-1 pl-1 pr-3" } }}
              testId="who-picker"
            />
            <Link href="/characters/new" className={cn(buttonVariants({ variant: "ghost", size: "sm" }), "rounded-pill border border-dashed border-line-control")}>
              <Plus aria-hidden /> New
            </Link>
          </div>
        </div>
      }
    />
  );
}

/** Each tab's panel (lib/ui-config/create-tabs.ts lists the tabs). */
const PANELS: Record<string, () => ReactNode> = {
  image: () => <ImagePanel />,
  video: () => <AnimatePanel />,
  talking: () => <TalkPanel />,
  pack: () => <PackPanel />,
};

function CreateTabs() {
  const router = useRouter();
  const params = useSearchParams();
  const flags = { video: useVideosEnabled(), talking: useTalkingEnabled() };
  const { tabs, active, off } = createTabs(flags, params.get("tab"));
  const panel = (id: string) => PANELS[id]?.() ?? null;
  // A tab that is switched off: its panel says so (no other tab opens instead).
  if (off || tabs.length < 2) return <>{panel(active)}</>;
  return (
    <Tabs
      label="What to make"
      variant="pill"
      testId="create-tabs"
      value={active}
      onValueChange={(v) => router.replace(`/create?tab=${v}`, { scroll: false })}
      items={tabs.map((t) => ({ value: t.id, label: t.label, testId: t.testId, content: panel(t.id) }))}
      className="space-y-6"
    />
  );
}

export default function CreatePage() {
  return (
    <div>
      <PageHeader title="Create" subtitle="Describe a scene, pick who is in it, and watch it render." />
      <Suspense fallback={<Skeleton className="h-64 w-full rounded-panel" />}>
        <CreateTabs />
      </Suspense>
    </div>
  );
}
