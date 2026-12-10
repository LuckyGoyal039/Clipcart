"use client";
import { ShieldCheck, Trash2 } from "lucide-react";
import { useParams, useRouter } from "next/navigation";
import { useState } from "react";
import { initials } from "@/components/ds/avatar/avatar";
import { Badge } from "@/components/ds/badge/badge";
import { Button } from "@/components/ds/button/button";
import { ConfirmDialog } from "@/components/ds/dialog/confirm-dialog";
import { ImageFrame } from "@/components/ds/image-frame/image-frame";
import { PageHeader } from "@/components/ds/page-header/page-header";
import { Skeleton } from "@/components/ds/skeleton/skeleton";
import { notify } from "@/components/ds/toast/toast";
import { CharacterPhotos } from "@/components/character-photos";
import { CharacterReadiness } from "@/components/character-readiness";
import { LoadError } from "@/components/load-error";
import { Studio } from "@/components/studio";
import { LoraPanel } from "@/components/lora-panel";
import { useApi } from "@/hooks/use-api";
import { api, toastError } from "@/lib/api";
import type { Character } from "@/lib/api-types";

export default function CharacterDetailPage() {
  const { characterId } = useParams<{ characterId: string }>();
  const router = useRouter();
  const { data: c, error, reload } = useApi<Character>(`/api/v1/characters/${characterId}`);
  const [photosKey, setPhotosKey] = useState(0);

  async function onDelete() {
    if (!c) return;
    try {
      await api(`/api/v1/characters/${c.id}`, { method: "DELETE" });
    } catch (e) {
      toastError(e);
      throw e;
    }
    notify.success(`${c.name} was deleted`);
    router.replace("/characters");
  }

  if (error) return <LoadError error={error} onRetry={reload} />;
  if (!c)
    return (
      <div className="space-y-6" aria-busy>
        <Skeleton className="h-16 w-72" />
        <Skeleton className="h-96 w-full" />
      </div>
    );

  return (
    <div>
      <PageHeader
        breadcrumbs={[{ label: "Characters", href: "/characters" }, { label: c.name }]}
        title={c.name}
        slotProps={{ title: { "data-testid": "character-name" } }}
        leading={
          c.coverPhotoUrl ? (
            <ImageFrame src={c.coverPhotoUrl} alt="" className="h-16 w-16 shadow-card ring-1 ring-line md:h-20 md:w-20" />
          ) : (
            <span aria-hidden className="grid h-16 w-16 place-items-center rounded-2xl bg-accent-subtle text-h3 text-accent-subtle-fg ring-1 ring-line md:h-20 md:w-20">
              {initials(c.name)}
            </span>
          )
        }
        meta={
          <div className="flex flex-wrap items-center gap-2">
            <Badge size="md">
              {c.photos.total} photo{c.photos.total === 1 ? "" : "s"}
            </Badge>
            <Badge size="md" icon={ShieldCheck} title="Consent version">
              Consent {c.consent.version}
            </Badge>
            <CharacterReadiness
              character={c}
              onReanalyzed={() => {
                setPhotosKey((k) => k + 1);
                void reload();
              }}
            />
          </div>
        }
        actions={
          <ConfirmDialog
            title={`Delete ${c.name}?`}
            description="This permanently removes all their photos and generated images."
            confirmLabel="Delete character"
            tone="danger"
            onConfirm={onDelete}
            trigger={
              <Button variant="danger" size="sm" leadingIcon={Trash2}>
                Delete character
              </Button>
            }
          />
        }
      />

      <div className="grid gap-8 xl:grid-cols-[minmax(0,1fr)_22rem]">
        <Studio character={c} />
        <div className="min-w-0 space-y-6">
          <CharacterPhotos character={c} onChanged={reload} refreshKey={photosKey} />
          <LoraPanel character={c} onChanged={reload} />
        </div>
      </div>
    </div>
  );
}
