"use client";
import { Plus, Users } from "lucide-react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense } from "react";
import { Studio } from "@/components/studio";
import { LinkButton } from "@/components/ui/button";
import { EmptyState, PageHeader, Skeleton } from "@/components/ui/misc";
import { useApi } from "@/hooks/use-api";
import type { Character, Page } from "@/lib/api-types";
import { cn } from "@/lib/cn";

function CreateInner() {
  const router = useRouter();
  const params = useSearchParams();
  const { data, loading } = useApi<Page<Character>>("/api/v1/characters?limit=50");
  const list = data?.data ?? [];
  const selectedId = params.get("character") ?? list[0]?.id ?? null;
  const selected = list.find((c) => c.id === selectedId) ?? null;

  if (loading && !data) return <Skeleton className="h-64 rounded-3xl" />;
  if (list.length === 0)
    return (
      <EmptyState
        icon={<Users className="h-6 w-6" />}
        title="Create a character first"
        body="ClipCart generates images of a specific person. Add one with a photo, then come back here."
        action={<LinkButton href="/characters/new"><Plus className="h-4 w-4" /> New character</LinkButton>}
      />
    );

  return (
    <Studio
      key={selected?.id ?? "none"}
      character={selected}
      header={
        <div className="flex gap-3 overflow-x-auto pb-1 scrollbar-thin" role="radiogroup" aria-label="Character">
          {list.map((c) => (
            <button
              key={c.id}
              role="radio"
              aria-checked={c.id === selected?.id}
              onClick={() => router.replace(`/create?character=${c.id}`, { scroll: false })}
              className={cn(
                "group flex shrink-0 items-center gap-2.5 rounded-2xl border py-1.5 pl-1.5 pr-4 transition",
                c.id === selected?.id ? "border-accent/60 bg-accent/10" : "border-line bg-surface hover:border-line-strong",
              )}
              data-testid="character-chip"
            >
              <span className="h-9 w-9 overflow-hidden rounded-xl bg-surface-2">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                {c.coverPhotoUrl && <img src={c.coverPhotoUrl} alt="" className="h-full w-full object-cover" />}
              </span>
              <span className="text-sm font-medium">{c.name}</span>
            </button>
          ))}
          <Link href="/characters/new" className="flex shrink-0 items-center gap-2 rounded-2xl border border-dashed border-line-strong px-4 text-sm text-muted hover:text-fg">
            <Plus className="h-4 w-4" /> New
          </Link>
        </div>
      }
    />
  );
}

export default function CreatePage() {
  return (
    <div className="mx-auto max-w-5xl">
      <PageHeader title="Create" subtitle="Pick a character, describe a scene, and watch it render." />
      <Suspense fallback={<Skeleton className="h-64 rounded-3xl" />}>
        <CreateInner />
      </Suspense>
    </div>
  );
}
