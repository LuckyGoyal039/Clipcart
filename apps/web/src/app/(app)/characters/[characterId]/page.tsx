"use client";
import { ArrowLeft, Trash2 } from "lucide-react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { useState } from "react";
import { toast } from "sonner";
import { ErrorPanel } from "@/components/error-panel";
import { CharacterPhotos } from "@/components/character-photos";
import { CharacterReadiness } from "@/components/character-readiness";
import { CharacterStudio } from "@/components/character-studio";
import { LoraPanel } from "@/components/lora-panel";
import { Button } from "@/components/ui/button";
import { Badge, Skeleton } from "@/components/ui/misc";
import { useApi } from "@/hooks/use-api";
import { api, toastError } from "@/lib/api";
import type { Character } from "@/lib/api-types";

export default function CharacterDetailPage() {
  const { characterId } = useParams<{ characterId: string }>();
  const router = useRouter();
  const { data: c, error, reload } = useApi<Character>(`/api/v1/characters/${characterId}`);
  const [deleting, setDeleting] = useState(false);
  const [photosKey, setPhotosKey] = useState(0);

  async function onDelete() {
    if (!c) return;
    if (!confirm(`Delete ${c.name}? This permanently removes all their photos and generated images.`)) return;
    setDeleting(true);
    try {
      await api(`/api/v1/characters/${c.id}`, { method: "DELETE" });
      toast.success(`${c.name} was deleted`);
      router.replace("/characters");
    } catch (e) {
      toastError(e);
      setDeleting(false);
    }
  }

  if (error) return <ErrorPanel error={error} onRetry={reload} />;
  if (!c)
    return (
      <div className="space-y-6">
        <Skeleton className="h-16 w-72" />
        <Skeleton className="h-[480px]" />
      </div>
    );

  return (
    <div>
      <Link href="/characters" className="mb-6 inline-flex items-center gap-1.5 text-sm text-muted hover:text-fg">
        <ArrowLeft className="h-4 w-4" /> Characters
      </Link>
      <div className="mb-8 flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-4">
          <div className="h-16 w-16 overflow-hidden rounded-2xl border border-line bg-surface">
            {c.coverPhotoUrl && (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={c.coverPhotoUrl} alt="" className="h-full w-full object-cover" />
            )}
          </div>
          <div>
            <h1 className="text-2xl font-semibold tracking-tight md:text-3xl" data-testid="character-name">
              {c.name}
            </h1>
            <div className="mt-1.5 flex flex-wrap items-center gap-2">
              <Badge>{c.photos.total} photo{c.photos.total === 1 ? "" : "s"}</Badge>
              <CharacterReadiness
                character={c}
                onReanalyzed={() => {
                  setPhotosKey((k) => k + 1);
                  void reload();
                }}
              />
              <Badge>Consent {c.consent.version}</Badge>
            </div>
          </div>
        </div>
        <Button variant="danger" size="sm" onClick={onDelete} loading={deleting}>
          <Trash2 className="h-3.5 w-3.5" /> Delete character
        </Button>
      </div>

      <div className="grid gap-8 xl:grid-cols-[1fr_360px]">
        <CharacterStudio character={c} />
        <div className="space-y-6">
          <CharacterPhotos character={c} onChanged={reload} refreshKey={photosKey} />
          <LoraPanel character={c} onChanged={reload} />
        </div>
      </div>
    </div>
  );
}
