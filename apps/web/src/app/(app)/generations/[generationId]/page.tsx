"use client";
import { ArrowLeft, Copy, ExternalLink, Trash2 } from "lucide-react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { useState } from "react";
import { toast } from "sonner";
import { ErrorPanel } from "@/components/error-panel";
import { GenerationStatusBadge, LiveProgress, PartialNotice, deleteQuestion } from "@/components/generation-card";
import { ImageScoreBadge, ScoreExplainer } from "@/components/score";
import { Button, LinkButton } from "@/components/ui/button";
import { Badge, Card, Skeleton } from "@/components/ui/misc";
import { useApi } from "@/hooks/use-api";
import { fmtDuration, isActive, useGeneration } from "@/hooks/use-generation";
import { api, toastError } from "@/lib/api";
import { FACE_METHOD_LABEL, type Generation } from "@/lib/api-types";
import { cn } from "@/lib/cn";

export default function GenerationPage() {
  const { generationId } = useParams<{ generationId: string }>();
  const { data, error, reload } = useApi<Generation>(`/api/v1/generations/${generationId}`);
  if (error) return <ErrorPanel error={error} onRetry={reload} />;
  if (!data)
    return (
      <div className="grid gap-8 lg:grid-cols-[1fr_380px]">
        <Skeleton className="aspect-square" />
        <Skeleton className="h-96" />
      </div>
    );
  return <Detail initial={data} />;
}

function Detail({ initial }: { initial: Generation }) {
  const router = useRouter();
  const [gen, setGen] = useGeneration(initial);
  const [loadedId, setLoadedId] = useState<string | null>(null);
  const [canceling, setCanceling] = useState(false);
  const [selected, setSelected] = useState(0);
  const sel = Math.min(selected, Math.max(0, gen.images.length - 1)); // clamped to the images made
  const img = gen.images[sel];
  const loaded = img != null && loadedId === img.id;
  const active = isActive(gen);
  const multi = gen.numImages > 1 || gen.images.length > 1;

  async function remove() {
    if (!confirm(deleteQuestion(gen))) return;
    try {
      await api(`/api/v1/generations/${gen.id}`, { method: "DELETE" });
      toast.success("Deleted");
      router.replace("/gallery");
    } catch (e) {
      toastError(e);
    }
  }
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

  return (
    <div>
      <Link href="/gallery" className="mb-6 inline-flex items-center gap-1.5 text-sm text-muted hover:text-fg">
        <ArrowLeft className="h-4 w-4" /> Gallery
      </Link>
      <div className="grid gap-8 lg:grid-cols-[minmax(0,1fr)_380px]">
        <div
          className="relative mx-auto w-full max-w-[760px] overflow-hidden rounded-3xl border border-line bg-bg-elev"
          style={{ aspectRatio: `${gen.settings.width} / ${gen.settings.height}` }}
          data-testid="generation-detail"
          data-status={gen.status}
          data-stage={gen.stage}
        >
          {img ? (
            <>
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img key={img.id} src={img.url} alt={gen.prompt} onLoad={() => setLoadedId(img.id)} className={cn("h-full w-full object-cover", loaded ? "animate-reveal" : "opacity-0")} data-testid="generated-image" data-position={img.position} />
              {loaded && (
                <div className="absolute left-4 top-4 animate-fade-up">
                  <ImageScoreBadge image={img} />
                </div>
              )}
            </>
          ) : (
            <div className={cn("absolute inset-0 grid place-items-center", active && "shimmer")}>
              {active && <div className="absolute inset-1/4 animate-glow rounded-full bg-accent/20 blur-3xl" />}
            </div>
          )}
        </div>

        {multi && gen.images.length > 0 && (
          <div className="mx-auto flex w-full max-w-[760px] flex-wrap gap-2 lg:col-start-1" role="group" aria-label="Images" data-testid="detail-strip">
            {gen.images.map((im, i) => (
              <button
                key={im.id}
                type="button"
                onClick={() => setSelected(i)}
                aria-pressed={i === sel}
                aria-label={`Image ${im.position + 1}`}
                className={cn(
                  "relative w-24 overflow-hidden rounded-xl border-2 bg-bg-elev transition",
                  i === sel ? "border-accent" : "border-line opacity-80 hover:border-line-strong hover:opacity-100",
                )}
                style={{ aspectRatio: `${gen.settings.width} / ${gen.settings.height}` }}
                data-testid="detail-thumb"
                data-position={im.position}
              >
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={im.thumbnailUrl} alt={`Image ${im.position + 1}`} className="h-full w-full object-cover" />
                <span className="dark absolute bottom-1 left-1 rounded-md bg-black/60 px-1 font-mono text-[10px] tabular-nums text-fg" data-testid="detail-thumb-score">
                  {im.scores.arcface == null ? "—" : im.scores.arcface.toFixed(2)}
                </span>
              </button>
            ))}
            {gen.images.length < gen.numImages && (
              <span className="self-center text-xs text-subtle">
                {gen.images.length} of {gen.numImages} made
              </span>
            )}
          </div>
        )}

        <aside className="space-y-4 lg:col-start-2 lg:row-start-1 lg:row-span-2">
          <Card className="space-y-4 p-5">
            <div className="flex flex-wrap items-center gap-1.5">
              <GenerationStatusBadge gen={gen} />
              {gen.characterName && (
                <Link href={`/characters/${gen.characterId}`}>
                  <Badge className="hover:text-fg">{gen.characterName}</Badge>
                </Link>
              )}
              <Badge data-testid="detail-method">SDXL · {FACE_METHOD_LABEL[gen.faceMethod] ?? gen.faceMethod}</Badge>
            </div>
            <p className="text-[15px] leading-relaxed">{gen.prompt}</p>
            {gen.negativePrompt && <p className="text-xs text-subtle">Avoid: {gen.negativePrompt}</p>}
            {active && <LiveProgress gen={gen} onCancel={cancel} canceling={canceling} />}
            <PartialNotice gen={gen} />
            {gen.status === "failed" && (
              <div className="rounded-2xl border border-bad/25 bg-bad/5 p-4" role="alert" data-testid="generation-error">
                <p className="text-sm font-medium text-bad">{gen.error?.message ?? "The generation failed."}</p>
                <p className="mt-1 font-mono text-[11px] text-subtle">{gen.error?.code ?? "INTERNAL"}</p>
              </div>
            )}
          </Card>

          {img && <ScoreExplainer image={img} />}

          <Card className="p-5">
            <dl className="grid grid-cols-2 gap-x-4 gap-y-3 text-sm">
              {[
                ["Size", `${gen.settings.width}×${gen.settings.height}`],
                ["Steps", String(gen.settings.steps)],
                ["Guidance", gen.settings.guidanceScale.toFixed(1)],
                ["Identity strength", gen.faceMethod === "prompt_only" ? "—" : gen.settings.identityStrength.toFixed(2)],
                ["Seed", String(img ? img.seed : gen.seed)],
                ["Face found", img ? (img.faceDetected ? "Yes" : "No") : "-"],
                ["GPU time", gen.timings.runMs != null ? fmtDuration(Math.round(gen.timings.runMs / 1000)) : "-"],
                ["Total time", gen.timings.totalMs != null ? fmtDuration(Math.round(gen.timings.totalMs / 1000)) : "-"],
                ["Created", new Date(gen.createdAt).toLocaleString()],
              ].map(([k, v]) => (
                <div key={k} className="min-w-0" data-testid={`detail-meta-${k.toLowerCase().replace(/ /g, "-")}`}>
                  <dt className="text-xs text-subtle">{k}</dt>
                  <dd className="truncate font-mono text-[13px]" title={v}>
                    {v}
                  </dd>
                </div>
              ))}
            </dl>
          </Card>

          <div className="flex flex-wrap gap-2">
            <LinkButton href={`/create?character=${gen.characterId}`} variant="secondary" size="sm">
              <Copy className="h-3.5 w-3.5" /> New with this character
            </LinkButton>
            {img && (
              <a href={img.url} target="_blank" rel="noreferrer" className="inline-flex h-8 items-center gap-1.5 rounded-lg px-3 text-xs text-muted hover:bg-surface-2 hover:text-fg">
                <ExternalLink className="h-3.5 w-3.5" /> Full size
              </a>
            )}
            {!active && (
              <Button variant="danger" size="sm" onClick={remove} className="ml-auto">
                <Trash2 className="h-3.5 w-3.5" /> Delete
              </Button>
            )}
          </div>
        </aside>
      </div>
    </div>
  );
}
