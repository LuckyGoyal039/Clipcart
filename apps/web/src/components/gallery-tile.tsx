"use client";
import { Link2 } from "lucide-react";
import Link from "next/link";
import { Badge } from "@/components/ds/badge/badge";
import { ImageFrame } from "@/components/ds/image-frame/image-frame";
import { GenerationStatusBadge, bestScore } from "@/components/generation-card";
import { ImageScoreBadge } from "@/components/score";
import { isActive } from "@/hooks/use-generation";
import type { Generation } from "@/lib/api-types";

const glass = "border-line-strong bg-bg/70 text-fg backdrop-blur-md";

/** One generation in a grid (gallery, home): its first image, the best face-match score, the status while it runs. */
export function GalleryTile({ g }: { g: Generation }) {
  const img = g.images[0];
  // The badge shows the best match of the set; the tile still shows the first image.
  const best = bestScore(g);
  const badgeImg = g.images.find((i) => i.scores.arcface === best && best != null) ?? img;
  return (
    <Link
      href={`/generations/${g.id}`}
      className="group block rounded-card focus-ring"
      data-testid="gallery-item"
      data-status={g.status}
    >
      <ImageFrame
        src={img?.thumbnailUrl}
        alt={g.prompt}
        state={img ? "ready" : isActive(g) ? "loading" : g.status === "failed" ? "error" : "empty"}
        errorLabel="Generation failed"
        className="ring-1 ring-line transition-[box-shadow,transform] duration-base ease-standard group-hover:-translate-y-0.5 group-hover:shadow-raised group-hover:ring-line-control"
        slotProps={{ img: { className: "transition-transform duration-slow ease-standard group-hover:scale-105" } }}
        imgProps={{ loading: "lazy" }}
        // No character (plain text-to-image): nothing to compare a face with, so no score badge.
        topLeft={badgeImg ? (g.characterId ? <ImageScoreBadge image={badgeImg} size="sm" /> : undefined) : <GenerationStatusBadge gen={g} />}
        topRight={g.shareUrl ? <Badge className={glass} icon={Link2} testId="shared-chip">Shared</Badge> : undefined}
        bottomLeft={img && isActive(g) ? <GenerationStatusBadge gen={g} /> : undefined}
        bottomRight={
          g.images.length > 1 || g.faceMethod === "prompt_only" || g.pack ? (
            <span className="flex min-w-0 gap-1">
              {g.pack && (
                <Badge className={glass} testId="pack-chip" title={`Photoshoot pack: ${g.pack.name}`}>
                  Pack: {g.pack.name}
                </Badge>
              )}
              {g.faceMethod === "prompt_only" && (
                <Badge className={glass} testId="method-chip" title="Prompt only: no face lock">
                  Prompt only
                </Badge>
              )}
              {g.images.length > 1 && (
                <Badge className={`${glass} font-mono tabular-nums`} testId="image-count" title={`${g.images.length} images`}>
                  ×{g.images.length}
                </Badge>
              )}
            </span>
          ) : undefined
        }
      />
      <div className="mt-2 min-w-0 px-0.5">
        <p className="truncate text-sm text-fg">{g.prompt}</p>
        <p className="truncate text-caption text-muted">
          {g.characterName ?? (g.characterId ? "Character" : "No character")} · {new Date(g.createdAt).toLocaleDateString(undefined, { month: "short", day: "numeric" })}
        </p>
      </div>
    </Link>
  );
}
