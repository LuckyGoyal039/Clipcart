"use client";
import { ImagePlus, Plus, Users } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { Button } from "@/components/ds/button/button";
import { Card } from "@/components/ds/card/card";
import { EmptyState } from "@/components/ds/empty-state/empty-state";
import { Field } from "@/components/ds/field/field";
import { ImageFrame } from "@/components/ds/image-frame/image-frame";
import { LinkButton } from "@/components/ds/link-button/link-button";
import { PageHeader } from "@/components/ds/page-header/page-header";
import { Select } from "@/components/ds/select/select";
import { Skeleton } from "@/components/ds/skeleton/skeleton";
import { LoadError } from "@/components/load-error";
import { AdForm } from "@/components/video/ad-form";
import { EndFramePicker, type EndFrameChoice } from "@/components/video/end-frame-picker";
import type { TalkingValues } from "@/components/video/talking-form";
import { problemText } from "@/components/video/use-video-source";
import { TalkingOffNotice, VideosOffNotice, useTalkingEnabled, useVideosEnabled } from "@/components/video/video-feature";
import { useApi } from "@/hooks/use-api";
import { useEndFrameCandidates } from "@/hooks/use-end-frame-candidates";
import { api } from "@/lib/api";
import type { Character, Page } from "@/lib/api-types";
import type { Video } from "@/lib/video-types";

/** /ad: the user's character presents a product. A talking video whose script comes from templates (no new API). */
export default function AdPage() {
  return (
    <div>
      <PageHeader
        title="Create an ad"
        subtitle="Your character presents a product: fill in a few lines and pick a voice."
        breadcrumbs={[{ label: "Videos", href: "/videos" }, { label: "Create an ad" }]}
      />
      <Gate />
    </div>
  );
}

function Gate() {
  const videosOn = useVideosEnabled();
  const talkingOn = useTalkingEnabled();
  if (!videosOn) return <VideosOffNotice />;
  if (!talkingOn) return <TalkingOffNotice />;
  return <Characters />;
}

function Characters() {
  const { data, loading, error, reload } = useApi<Page<Character>>("/api/v1/characters?limit=50");
  if (error && !data) return <LoadError error={error} onRetry={reload} />;
  if (loading && !data) return <Skeleton className="h-96" testId="ad-loading" />;
  const list = data?.data ?? [];
  if (list.length === 0) {
    return (
      <EmptyState
        icon={Users}
        title="Add a character first"
        body="The ad is presented by one of your characters: add one with a photo, then come back here."
        testId="ad-no-character"
        action={
          <LinkButton href="/characters/new" leadingIcon={Plus}>
            New character
          </LinkButton>
        }
      />
    );
  }
  return <Maker characters={list} />;
}

function Maker({ characters }: { characters: Character[] }) {
  const router = useRouter();
  const [characterId, setCharacterId] = useState(characters[0].id);
  const [presenter, setPresenter] = useState<EndFrameChoice | null>(null);
  // One key per form open: a double click or a retry returns the same video.
  const [idemKey] = useState(() => crypto.randomUUID());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(v: TalkingValues) {
    if (!presenter) return;
    setBusy(true);
    setError(null);
    const source = presenter.kind === "generation_image" ? { kind: presenter.kind, imageId: presenter.imageId } : { kind: presenter.kind, photoId: presenter.photoId };
    try {
      const video = await api<Video>("/api/v1/videos/talking", {
        method: "POST",
        json: { source, ...v },
        headers: { "Idempotency-Key": idemKey },
      });
      router.replace(`/videos/${video.id}`);
    } catch (e) {
      setError(problemText(e));
      setBusy(false);
    }
  }

  const presenterColumn = (
    <Card padding="sm" className="space-y-3">
      <Field label="Character">
        <Select
          value={characterId}
          options={characters.map((c) => ({ value: c.id, label: c.name }))}
          onChange={(e) => {
            setCharacterId(e.target.value);
            setPresenter(null);
          }}
          testId="ad-character"
        />
      </Field>
      {/* Keyed by character: its picture lists load afresh, never showing the previous character's. */}
      <PresenterPicker key={characterId} characterId={characterId} value={presenter} onChange={setPresenter} />
    </Card>
  );

  return <AdForm presenter={presenterColumn} presenterReady={presenter !== null} onSubmit={submit} busy={busy} error={error} />;
}

/** The chosen picture, or a button that opens the picker over the character's accepted photos and generated images. */
function PresenterPicker({ characterId, value, onChange }: { characterId: string; value: EndFrameChoice | null; onChange: (c: EndFrameChoice) => void }) {
  const [open, setOpen] = useState(false);
  const { onOpen, ...candidates } = useEndFrameCandidates(characterId);
  const openPicker = () => {
    onOpen?.();
    setOpen(true);
  };
  return (
    <>
      {value ? (
        <figure className="min-w-0">
          <ImageFrame src={value.thumbnailUrl} alt={`Presenter: ${value.label}`} state={value.thumbnailUrl ? "ready" : "empty"} aspect="square" testId="ad-presenter" />
          <figcaption className="mt-2 flex items-center justify-between gap-2">
            <span className="truncate text-caption text-muted">{value.label}</span>
            <Button variant="ghost" size="sm" onClick={openPicker} testId="ad-presenter-change">
              Change
            </Button>
          </figcaption>
        </figure>
      ) : (
        <button
          type="button"
          onClick={openPicker}
          data-testid="ad-presenter-choose"
          className="grid aspect-square w-full place-items-center rounded-2xl border-2 border-dashed border-line-control px-2 text-center text-sm text-muted transition-colors duration-fast hover:border-accent hover:text-fg focus-ring"
        >
          <span className="flex flex-col items-center gap-1.5">
            <ImagePlus aria-hidden className="h-5 w-5" />
            Choose the presenter
          </span>
        </button>
      )}
      <p className="text-caption text-muted">An accepted photo of the character, or an image generated with it.</p>
      <EndFramePicker
        {...candidates}
        open={open}
        onOpenChange={setOpen}
        value={value}
        onPick={onChange}
        title="Choose the presenter"
        description="The picture that will speak in the ad."
        emptyTitle="No pictures yet"
        emptyBody="This character has no accepted photos or generated images yet."
      />
    </>
  );
}
