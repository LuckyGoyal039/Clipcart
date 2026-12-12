"use client";
import { Clapperboard, Copy, ExternalLink, MessageSquareText } from "lucide-react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { useState } from "react";
import { cn } from "@/components/ds/_internal/cn";
import { Badge } from "@/components/ds/badge/badge";
import { Breadcrumbs } from "@/components/ds/breadcrumbs/breadcrumbs";
import { buttonVariants } from "@/components/ds/button/button";
import { Card } from "@/components/ds/card/card";
import { ImageFrame } from "@/components/ds/image-frame/image-frame";
import { LinkButton } from "@/components/ds/link-button/link-button";
import { Skeleton } from "@/components/ds/skeleton/skeleton";
import { notify } from "@/components/ds/toast/toast";
import { DeleteGenerationButton, GenerationError, GenerationStatusBadge, LiveProgress, PartialNotice } from "@/components/generation-card";
import { LoadError } from "@/components/load-error";
import { useTalkingEnabled, useVideosEnabled } from "@/components/video/video-feature";
import { ImageScoreBadge, ScoreExplainer } from "@/components/score";
import { ShareButton } from "@/components/share-button";
import { useApi } from "@/hooks/use-api";
import { fmtDuration, isActive, useGeneration } from "@/hooks/use-generation";
import { api, toastError } from "@/lib/api";
import { FACE_METHOD_LABEL, type Generation } from "@/lib/api-types";

export default function GenerationPage() {
  const { generationId } = useParams<{ generationId: string }>();
  const { data, error, reload } = useApi<Generation>(`/api/v1/generations/${generationId}`);
  if (error) return <LoadError error={error} onRetry={reload} />;
  if (!data)
    return (
      <div className="grid gap-8 lg:grid-cols-[minmax(0,1fr)_24rem]" aria-busy>
        <Skeleton shape="image" />
        <Skeleton className="h-96 w-full" />
      </div>
    );
  return <Detail initial={data} />;
}

function Detail({ initial }: { initial: Generation }) {
  const router = useRouter();
  const videosOn = useVideosEnabled();
  const talkingOn = useTalkingEnabled();
  const [gen, setGen] = useGeneration(initial);
  const [loadedId, setLoadedId] = useState<string | null>(null);
  const [canceling, setCanceling] = useState(false);
  const [selected, setSelected] = useState(0);
  const sel = Math.min(selected, Math.max(0, gen.images.length - 1)); // clamped to the images made
  const img = gen.images[sel];
  const loaded = img != null && loadedId === img.id;
  const active = isActive(gen);
  const multi = gen.numImages > 1 || gen.images.length > 1;
  const ratio = { width: gen.settings.width, height: gen.settings.height };

  async function cancel() {
    setCanceling(true);
    try {
      setGen(await api<Generation>(`/api/v1/generations/${gen.id}/cancel`, { method: "POST" }));
    } catch (e) {
      toastError(e);
    } finally {
      setCanceling(false);
    }
  }

  const meta: [string, string][] = [
    ["Size", `${gen.settings.width}×${gen.settings.height}`],
    ["Steps", String(gen.settings.steps)],
    ["Guidance", gen.settings.guidanceScale.toFixed(1)],
    ["Identity strength", gen.faceMethod === "prompt_only" ? "—" : gen.settings.identityStrength.toFixed(2)],
    ["Seed", String(img ? img.seed : gen.seed)],
    ["Face found", img ? (img.faceDetected ? "Yes" : "No") : "-"],
    ["GPU time", gen.timings.runMs != null ? fmtDuration(Math.round(gen.timings.runMs / 1000)) : "-"],
    ["Total time", gen.timings.totalMs != null ? fmtDuration(Math.round(gen.timings.totalMs / 1000)) : "-"],
    ["Created", new Date(gen.createdAt).toLocaleString()],
  ];

  return (
    <div>
      <h1 className="sr-only">Generation: {gen.prompt.length > 80 ? `${gen.prompt.slice(0, 80)}…` : gen.prompt}</h1>
      <Breadcrumbs className="mb-6 min-w-0" items={[{ label: "Gallery", href: "/gallery" }, { label: gen.prompt.length > 48 ? `${gen.prompt.slice(0, 48)}…` : gen.prompt }]} />
      <div className="grid gap-8 lg:grid-cols-[minmax(0,1fr)_24rem]">
        <div className="min-w-0 space-y-4">
          <ImageFrame
            key={img?.id ?? "none"}
            src={img?.url}
            alt={gen.prompt}
            ratio={ratio}
            state={img ? "ready" : active ? "loading" : gen.status === "failed" ? "error" : "empty"}
            errorLabel="No image: the generation failed"
            className="mx-auto w-full max-w-3xl rounded-panel shadow-raised ring-1 ring-line"
            testId="generation-detail"
            data-status={gen.status}
            data-stage={gen.stage}
            slotProps={{ img: { "data-testid": "generated-image", className: loaded ? "animate-reveal" : "opacity-0" } }}
            imgProps={img ? ({ onLoad: () => setLoadedId(img.id), "data-position": img.position } as React.ComponentProps<"img">) : undefined}
            topLeft={img && loaded && gen.characterId ? <ImageScoreBadge image={img} className="animate-fade-up" /> : undefined}
          />

          {multi && gen.images.length > 0 && (
            <div className="mx-auto flex w-full max-w-3xl flex-wrap items-center gap-2" role="group" aria-label="Images" data-testid="detail-strip">
              {gen.images.map((im, i) => (
                <button
                  key={im.id}
                  type="button"
                  onClick={() => setSelected(i)}
                  aria-pressed={i === sel}
                  className={cn(
                    "relative w-20 overflow-hidden rounded-control ring-2 transition-[box-shadow,opacity] duration-fast focus-ring md:w-24",
                    i === sel ? "ring-accent" : "opacity-80 ring-line hover:opacity-100 hover:ring-line-control",
                  )}
                  style={{ aspectRatio: `${ratio.width} / ${ratio.height}` }}
                  data-testid="detail-thumb"
                  data-position={im.position}
                >
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src={im.thumbnailUrl} alt={`Image ${im.position + 1}`} className="h-full w-full object-cover" />
                  <span className="dark absolute bottom-1 left-1 rounded-chip bg-bg/70 px-1 font-mono text-caption tabular-nums text-fg backdrop-blur-md" data-testid="detail-thumb-score">
                    {im.scores.arcface == null ? "—" : im.scores.arcface.toFixed(2)}
                  </span>
                </button>
              ))}
              {gen.images.length < gen.numImages && (
                <span className="text-caption text-muted">
                  {gen.images.length} of {gen.numImages} made
                </span>
              )}
            </div>
          )}
        </div>

        <aside aria-label="Generation details" className="min-w-0 space-y-4">
          <Card className="space-y-4">
            <div className="flex flex-wrap items-center gap-1.5">
              <GenerationStatusBadge gen={gen} />
              {gen.characterName && (
                <Link href={`/characters/${gen.characterId}`} className="min-w-0 max-w-full rounded-pill focus-ring">
                  <Badge className="hover:text-fg">{gen.characterName}</Badge>
                </Link>
              )}
              <Badge testId="detail-method">SDXL · {FACE_METHOD_LABEL[gen.faceMethod] ?? gen.faceMethod}</Badge>
            </div>
            <p className="text-base leading-relaxed text-fg wrap-anywhere">{gen.prompt}</p>
            {gen.negativePrompt && <p className="text-caption text-muted wrap-anywhere">Avoid: {gen.negativePrompt}</p>}
            {active && <LiveProgress gen={gen} onCancel={cancel} canceling={canceling} />}
            <PartialNotice gen={gen} />
            <GenerationError gen={gen} />
          </Card>

          {img && gen.characterId && <ScoreExplainer image={img} />}

          <Card>
            <h2 className="mb-3 text-label uppercase text-muted">Settings</h2>
            <dl className="grid grid-cols-2 gap-x-4 gap-y-3">
              {meta.map(([k, v]) => (
                <div key={k} className={cn("min-w-0", k === "Created" && "col-span-2")} data-testid={`detail-meta-${k.toLowerCase().replace(/ /g, "-")}`}>
                  <dt className="text-caption text-muted">{k}</dt>
                  <dd className="truncate font-mono text-sm text-fg" title={v}>
                    {v}
                  </dd>
                </div>
              ))}
            </dl>
          </Card>

          <div className="flex flex-wrap items-center gap-2">
            {gen.characterId && (
              <LinkButton href={`/create?character=${gen.characterId}`} variant="secondary" size="sm" leadingIcon={Copy}>
                New with this character
              </LinkButton>
            )}
            {img && (
              <a href={img.url} target="_blank" rel="noreferrer" className={buttonVariants({ variant: "ghost", size: "sm" })}>
                <ExternalLink aria-hidden /> Full size
              </a>
            )}
            {img && videosOn && gen.characterId && (
              <LinkButton href={`/videos/new?generationId=${gen.id}&imageId=${img.id}`} variant="ghost" size="sm" leadingIcon={Clapperboard} testId="animate-image">
                Animate
              </LinkButton>
            )}
            {img && talkingOn && gen.characterId && (
              <LinkButton href={`/videos/talk?generationId=${gen.id}&imageId=${img.id}`} variant="ghost" size="sm" leadingIcon={MessageSquareText} testId="talk-image">
                Make it talk
              </LinkButton>
            )}
            {gen.status === "succeeded" && gen.images.length > 0 && <ShareButton kind="generation" id={gen.id} shareUrl={gen.shareUrl} />}
            {!active && (
              <DeleteGenerationButton
                gen={gen}
                className="ml-auto"
                onDeleted={() => {
                  notify.success("Deleted");
                  router.replace("/gallery");
                }}
              />
            )}
          </div>
        </aside>
      </div>
    </div>
  );
}
