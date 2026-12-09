"use client";
import { Plus, Users } from "lucide-react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense } from "react";
import { Avatar } from "@/components/ds/avatar/avatar";
import { buttonVariants } from "@/components/ds/button/button";
import { cn } from "@/components/ds/_internal/cn";
import { EmptyState } from "@/components/ds/empty-state/empty-state";
import { LinkButton } from "@/components/ds/link-button/link-button";
import { PageHeader } from "@/components/ds/page-header/page-header";
import { SegmentedControl } from "@/components/ds/segmented-control/segmented-control";
import { Skeleton } from "@/components/ds/skeleton/skeleton";
import { LoadError } from "@/components/load-error";
import { Studio } from "@/components/studio";
import { useApi } from "@/hooks/use-api";
import type { Character, Page } from "@/lib/api-types";

function CreateInner() {
  const router = useRouter();
  const params = useSearchParams();
  const { data, loading, error, reload } = useApi<Page<Character>>("/api/v1/characters?limit=50");
  const list = data?.data ?? [];
  const selectedId = params.get("character") ?? list[0]?.id ?? null;
  const selected = list.find((c) => c.id === selectedId) ?? null;

  if (error && !data) return <LoadError error={error} onRetry={reload} />;
  if (loading && !data) return <Skeleton className="h-64 w-full rounded-panel" />;
  if (list.length === 0)
    return (
      <EmptyState
        icon={Users}
        title="Create a character first"
        body="ClipCart generates images of a specific person. Add one with a photo, then come back here."
        action={
          <LinkButton href="/characters/new" leadingIcon={Plus}>
            New character
          </LinkButton>
        }
      />
    );

  return (
    // Not keyed by character: a remount would drop keyboard focus from the picker (arrow keys switch characters).
    <Studio
      character={selected}
      layout="rail"
      header={
        <div className="flex flex-wrap items-center gap-2">
          <SegmentedControl
            label="Character"
            options={list.map((c) => ({
              value: c.id,
              label: (
                <>
                  <Avatar name={c.name} src={c.coverPhotoUrl} size="xs" decorative />
                  <span className="max-w-40 truncate">{c.name}</span>
                </>
              ),
              testId: "character-chip",
            }))}
            value={selected?.id}
            onValueChange={(id) => router.replace(`/create?character=${id}`, { scroll: false })}
            shape="pill"
            size="md"
            slotProps={{ item: { className: "py-1 pl-1 pr-3" } }}
          />
          <Link href="/characters/new" className={cn(buttonVariants({ variant: "ghost", size: "sm" }), "rounded-pill border border-dashed border-line-control")}>
            <Plus aria-hidden /> New
          </Link>
        </div>
      }
    />
  );
}

export default function CreatePage() {
  return (
    <div>
      <PageHeader title="Create" subtitle="Pick a character, describe a scene, and watch it render." />
      <Suspense fallback={<Skeleton className="h-64 w-full rounded-panel" />}>
        <CreateInner />
      </Suspense>
    </div>
  );
}
