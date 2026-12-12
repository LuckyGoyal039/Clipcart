"use client";
import { ImageIcon } from "lucide-react";
import Link from "next/link";
import { EmptyState } from "@/components/ds/empty-state/empty-state";
import { ImageFrame } from "@/components/ds/image-frame/image-frame";
import { LinkButton } from "@/components/ds/link-button/link-button";
import { Skeleton } from "@/components/ds/skeleton/skeleton";
import { LoadError } from "@/components/load-error";
import { useApi } from "@/hooks/use-api";
import type { Character, Generation, Page } from "@/lib/api-types";

type Choice = { key: string; kind: "generation_image" | "character_photo"; href: string; thumbnailUrl: string | null; label: string };

/** /create?tab=…&generationId=…&imageId=… or …&characterId=…&photoId=… : the query the video panels read. */
const imageHref = (tab: string, g: Generation, imageId: string) => `/create?tab=${tab}&generationId=${g.id}&imageId=${imageId}`;
const photoHref = (tab: string, c: Character, photoId: string) => `/create?tab=${tab}&characterId=${c.id}&photoId=${photoId}`;

function Grid({ title, items }: { title: string; items: Choice[] }) {
  if (items.length === 0) return null;
  return (
    <section className="space-y-2">
      <h2 className="text-label uppercase text-muted">{title}</h2>
      <ul className="grid grid-cols-3 gap-2 sm:grid-cols-4 lg:grid-cols-6">
        {items.map((it) => (
          <li key={it.key}>
            <Link
              href={it.href}
              replace
              scroll={false}
              className="group block rounded-xl focus-ring"
              data-testid="source-option"
              data-kind={it.kind}
              aria-label={it.label}
              title={it.label}
            >
              <ImageFrame
                src={it.thumbnailUrl}
                alt=""
                radius="md"
                state={it.thumbnailUrl ? "ready" : "empty"}
                className="ring-1 ring-line transition-shadow duration-fast group-hover:ring-line-control"
              />
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}

/**
 * Pick the still a video starts from: your recent images, or a character's reference photo. A pick puts its ids in
 * the query (same shape the Animate and Make it talk links use), so the form below loads that source.
 */
export function SourcePicker({ tab, verb }: { tab: "video" | "talking"; verb: string }) {
  const gens = useApi<Page<Generation>>("/api/v1/generations?status=succeeded&limit=12");
  const chars = useApi<Page<Character>>("/api/v1/characters?limit=50");
  if (gens.error && !gens.data) return <LoadError error={gens.error} onRetry={gens.reload} />;
  if (!gens.data || (!chars.data && !chars.error)) return <Skeleton className="h-48 w-full rounded-panel" testId="source-picker-loading" />;

  // An image made with nobody in it cannot start a video (the API answers 422): only images of a character.
  const images: Choice[] = gens.data.data.flatMap((g) =>
    (g.characterId ? g.images : []).map((im) => ({
      key: im.id,
      kind: "generation_image" as const,
      href: imageHref(tab, g, im.id),
      thumbnailUrl: im.thumbnailUrl,
      label: `Image ${im.position + 1} of “${[...g.prompt].slice(0, 60).join("")}”`,
    })),
  );
  const photos: Choice[] = (chars.data?.data ?? []).flatMap((c) =>
    c.readiness.referencePhotoId
      ? [{ key: c.id, kind: "character_photo" as const, href: photoHref(tab, c, c.readiness.referencePhotoId), thumbnailUrl: c.coverPhotoUrl, label: `${c.name}'s photo` }]
      : [],
  );

  return (
    <div className="space-y-5" data-testid="source-picker">
      <p className="text-body text-muted">Pick the image to {verb}.</p>
      {images.length === 0 && photos.length === 0 ? (
        <EmptyState
          icon={ImageIcon}
          title="No images yet"
          body={`Make an image first (or add a character with a photo), then come back to ${verb} it.`}
          action={
            <LinkButton href="/create?tab=image" variant="secondary">
              Make an image
            </LinkButton>
          }
        />
      ) : (
        <>
          <Grid title="Your images" items={images} />
          <Grid title="Character photos" items={photos} />
        </>
      )}
    </div>
  );
}

/** Shown above a video form: go back to the picker. */
export function ChangeSource({ tab }: { tab: "video" | "talking" }) {
  return (
    <LinkButton href={`/create?tab=${tab}`} variant="ghost" size="sm" testId="source-change" replace scroll={false}>
      Pick another image
    </LinkButton>
  );
}
