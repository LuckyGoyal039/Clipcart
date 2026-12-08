"use client";
import { AlertTriangle, Check, Clock, Copy, ExternalLink, Loader2, RotateCcw, Trash2, X } from "lucide-react";
import Link from "next/link";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { ImageScoreBadge } from "@/components/score";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/misc";
import { fmtDuration, isActive, useElapsed, useGeneration } from "@/hooks/use-generation";
import { api, toastError } from "@/lib/api";
import { FACE_METHOD_LABEL, type Generation, type GenerationStage } from "@/lib/api-types";
import { cn } from "@/lib/cn";

export const STAGES: { id: GenerationStage; label: string }[] = [
  { id: "queued", label: "In queue" },
  { id: "starting_gpu", label: "Waking the GPU" },
  { id: "loading_model", label: "Loading the model" },
  { id: "generating", label: "Generating" },
  { id: "scoring", label: "Scoring the face" },
  { id: "uploading", label: "Saving" },
];

export function stageIndex(stage: GenerationStage) {
  const i = STAGES.findIndex((s) => s.id === stage);
  return stage === "done" ? STAGES.length : Math.max(0, i);
}

/** Changes the tab title when a generation finishes while the tab is in the background. */
function useDoneTitle(gen: Generation) {
  useEffect(() => {
    if (isActive(gen) || !document.hidden) return;
    const prev = document.title;
    document.title = gen.status === "succeeded" ? "Image ready · ClipCart" : "Generation failed · ClipCart";
    const restore = () => {
      if (!document.hidden) {
        document.title = prev;
        document.removeEventListener("visibilitychange", restore);
      }
    };
    document.addEventListener("visibilitychange", restore);
    return () => document.removeEventListener("visibilitychange", restore);
  }, [gen.status]); // eslint-disable-line react-hooks/exhaustive-deps
}

export function LiveProgress({ gen, onCancel, canceling }: { gen: Generation; onCancel?: () => void; canceling?: boolean }) {
  const active = isActive(gen);
  const elapsed = useElapsed(gen.createdAt, gen.completedAt, active);
  const idx = stageIndex(gen.stage);
  const queuedLong = gen.status === "queued" && elapsed > 60;
  const hint =
    gen.status === "queued"
      ? queuedLong
        ? "Still waiting for the GPU worker to pick this up. It starts as soon as the worker is online."
        : gen.queuePosition && gen.queuePosition > 1
          ? `${gen.queuePosition - 1} ahead of you in the queue.`
          : "Next in line. Usually 1-4 min on the local GPU."
      : elapsed > 240
        ? "Taking longer than usual. The GPU is still working on it."
        : `Usually 1-4 min${gen.numImages > 1 ? " per image" : ""} on the local GPU. You can leave this page; it keeps going.`;
  const width = gen.status === "queued" ? 3 : Math.max(5, gen.progress);
  const n = gen.numImages;
  const current = Math.min(gen.images.length + 1, n); // the image being made now
  const label =
    gen.status === "queued" && gen.images.length > 0
      ? "Retrying the remaining images"
      : gen.stage === "generating" && n > 1
        ? `Generating · image ${current} of ${n}${gen.progress > 0 ? ` · ${gen.progress}%` : ""}`
        : `${STAGES[Math.min(idx, STAGES.length - 1)].label}${gen.stage === "generating" && gen.progress > 0 ? ` · ${gen.progress}%` : ""}`;

  return (
    <div className="space-y-4" data-testid="live-progress" data-status={gen.status} data-stage={gen.stage}>
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <span className="relative flex h-2.5 w-2.5">
            <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-accent opacity-60" />
            <span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-accent" />
          </span>
          <span className="text-sm font-medium" data-testid="stage-label">
            {label}
          </span>
          {gen.status === "queued" && gen.queuePosition != null && (
            <Badge tone="info" data-testid="queue-position">#{gen.queuePosition} in queue</Badge>
          )}
        </div>
        <span className="flex items-center gap-1.5 font-mono text-xs tabular-nums text-muted" data-testid="elapsed">
          <Clock className="h-3.5 w-3.5" /> {fmtDuration(elapsed)}
        </span>
      </div>
      <div className="h-1.5 overflow-hidden rounded-full bg-surface-2">
        <div
          className={cn("h-full rounded-full bg-gradient-to-r from-accent to-accent-2 transition-all duration-700", gen.status === "queued" && "animate-pulse")}
          style={{ width: `${width}%` }}
          role="progressbar"
          aria-valuenow={gen.progress}
          aria-valuemin={0}
          aria-valuemax={100}
        />
      </div>
      <ol className="grid grid-cols-3 gap-x-3 gap-y-1.5">
        {STAGES.map((s, i) => (
          <li key={s.id} className={cn("flex items-center gap-1.5 text-[11px]", i < idx ? "text-ok" : i === idx ? "text-fg" : "text-subtle")}>
            {i < idx ? <Check className="h-3 w-3" /> : i === idx ? <Loader2 className="h-3 w-3 animate-spin" /> : <span className="h-1.5 w-1.5 rounded-full bg-current opacity-50" />}
            <span className="truncate">{s.label}</span>
          </li>
        ))}
      </ol>
      <div className="flex items-center justify-between gap-3">
        <p className="text-xs text-muted">{hint}</p>
        {gen.status === "queued" && onCancel && (
          <Button variant="ghost" size="sm" onClick={onCancel} loading={canceling}>
            <X className="h-3.5 w-3.5" /> Cancel
          </Button>
        )}
      </div>
    </div>
  );
}

function ImageFrame({ gen, children, className, ...rest }: { gen: Generation; children: React.ReactNode; className?: string } & React.ComponentProps<"div">) {
  const { width, height } = gen.settings;
  return (
    <div className={cn("relative overflow-hidden rounded-2xl border border-line bg-bg-elev", className)} style={{ aspectRatio: `${width} / ${height}` }} {...rest}>
      {children}
    </div>
  );
}

/** Delete confirmation, plural for several images ("its 3 images"). */
export function deleteQuestion(gen: Pick<Generation, "images">): string {
  const k = gen.images.length;
  return k === 0 ? "Delete this generation?" : k === 1 ? "Delete this generation and its image?" : `Delete this generation and its ${k} images?`;
}

/** Best ArcFace score over the images made (null when none has a face). */
export function bestScore(gen: Pick<Generation, "images">): number | null {
  const s = gen.images.map((i) => i.scores.arcface).filter((v): v is number => v != null);
  return s.length ? Math.max(...s) : null;
}

/** numImages > 1: one cell per position, in order. Thumbnails here (saves egress); a click opens full size. */
function ResultsGrid({ gen }: { gen: Generation }) {
  const active = isActive(gen);
  const byPos = new Map(gen.images.map((i) => [i.position, i]));
  return (
    <div className="grid grid-cols-2 gap-2" data-testid="results-grid">
      {Array.from({ length: gen.numImages }, (_, p) => {
        const img = byPos.get(p);
        if (img)
          return (
            <ImageFrame key={p} gen={gen} className="rounded-xl">
              <a href={img.url} target="_blank" rel="noreferrer" className="block h-full w-full" data-testid="result-image" data-position={p} aria-label={`Image ${p + 1}, full size`}>
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={img.thumbnailUrl} alt={`${gen.prompt} (${p + 1})`} className="h-full w-full animate-reveal object-cover" />
              </a>
              <div className="pointer-events-none absolute left-2 top-2">
                <ImageScoreBadge image={img} size="sm" className="whitespace-nowrap" />
              </div>
            </ImageFrame>
          );
        return active ? (
          <ImageFrame key={p} gen={gen} className="rounded-xl" data-testid="result-pending" data-position={p}>
            <div className="shimmer absolute inset-0 grid place-items-center">
              <Loader2 className="h-5 w-5 animate-spin text-accent/70" />
            </div>
          </ImageFrame>
        ) : (
          <ImageFrame key={p} gen={gen} className="rounded-xl border-dashed" data-testid="result-missing" data-position={p}>
            <div className="absolute inset-0 grid place-items-center text-xs text-subtle">Not made</div>
          </ImageFrame>
        );
      })}
    </div>
  );
}

/** A succeeded generation that made fewer images than asked (the worker records why). */
export function PartialNotice({ gen }: { gen: Generation }) {
  if (gen.status !== "succeeded" || !gen.error) return null;
  return (
    <div className="rounded-2xl border border-warn/25 bg-warn/5 p-4" role="status" data-testid="partial-notice">
      <p className="text-sm font-medium text-warn">{gen.error.message}</p>
      <p className="mt-1 font-mono text-[11px] text-subtle">{gen.error.code}</p>
    </div>
  );
}

export function GenerationCard({
  initial,
  onReuse,
  onRetry,
  onDeleted,
}: {
  initial: Generation;
  onReuse?: (g: Generation) => void;
  onRetry?: (g: Generation) => void;
  onDeleted?: (id: string) => void;
}) {
  const [gen, setGen] = useGeneration(initial, (g) => {
    if (g.status === "succeeded")
      toast.success(
        g.numImages > 1
          ? g.images.length < g.numImages
            ? `${g.images.length} of ${g.numImages} images are ready`
            : `Your ${g.numImages} images are ready`
          : "Your image is ready",
        { description: g.prompt.slice(0, 80) },
      );
    else if (g.status === "failed") toast.error("Generation failed", { description: `${g.error?.message ?? ""} — ${g.error?.code ?? "INTERNAL"}` });
  });
  useDoneTitle(gen);
  const [canceling, setCanceling] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const image = gen.images[0];
  const active = isActive(gen);
  const multi = gen.numImages > 1;
  const best = bestScore(gen);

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

  async function remove() {
    if (!confirm(deleteQuestion(gen))) return;
    try {
      await api(`/api/v1/generations/${gen.id}`, { method: "DELETE" });
      onDeleted?.(gen.id);
    } catch (e) {
      toastError(e);
    }
  }

  return (
    <article className="animate-fade-up overflow-hidden rounded-3xl border border-line bg-surface" data-testid="generation-card" data-generation-id={gen.id} data-status={gen.status} data-stage={gen.stage}>
      <div className="grid gap-0 md:grid-cols-[minmax(0,380px)_1fr]">
        <div className="p-4 md:p-5">
          {multi ? (
            <ResultsGrid gen={gen} />
          ) : (
          <ImageFrame gen={gen} className="max-h-[520px]">
            {image ? (
              <>
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  src={image.url}
                  alt={gen.prompt}
                  onLoad={() => setLoaded(true)}
                  className={cn("h-full w-full object-cover", loaded ? "animate-reveal" : "opacity-0")}
                  data-testid="generated-image"
                />
                {loaded && (
                  <div className="absolute left-3 top-3 animate-fade-up" style={{ animationDelay: "400ms" }}>
                    <ImageScoreBadge image={image} />
                  </div>
                )}
              </>
            ) : active ? (
              <div className="shimmer absolute inset-0 grid place-items-center">
                <div className="absolute inset-10 animate-glow rounded-full bg-accent/20 blur-3xl" />
                <Loader2 className="relative h-7 w-7 animate-spin text-accent/80" />
              </div>
            ) : (
              <div className="absolute inset-0 grid place-items-center text-subtle">
                {gen.status === "failed" ? <AlertTriangle className="h-7 w-7 text-bad/70" /> : <X className="h-7 w-7" />}
              </div>
            )}
          </ImageFrame>
          )}
        </div>

        <div className="flex min-w-0 flex-col gap-5 border-t border-line p-5 md:border-l md:border-t-0 md:p-6">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <div className="mb-2 flex flex-wrap items-center gap-1.5">
                <StatusBadge gen={gen} />
                {gen.characterName && <Badge>{gen.characterName}</Badge>}
              </div>
              <p className="line-clamp-3 text-[15px] leading-relaxed" title={gen.prompt}>
                {gen.prompt}
              </p>
              {gen.negativePrompt && <p className="mt-1 line-clamp-1 text-xs text-subtle">Avoid: {gen.negativePrompt}</p>}
            </div>
            <Link href={`/generations/${gen.id}`} className="shrink-0 rounded-lg p-2 text-muted hover:bg-surface-2 hover:text-fg" aria-label="Open details">
              <ExternalLink className="h-4 w-4" />
            </Link>
          </div>

          {active && <LiveProgress gen={gen} onCancel={cancel} canceling={canceling} />}

          <PartialNotice gen={gen} />

          {gen.status === "failed" && (
            <div className="rounded-2xl border border-bad/25 bg-bad/5 p-4" role="alert" data-testid="generation-error">
              <p className="text-sm font-medium text-bad">{gen.error?.message ?? "The generation failed."}</p>
              <p className="mt-1 font-mono text-[11px] text-subtle">{gen.error?.code ?? "INTERNAL"}{gen.error?.retryable ? " · retryable" : ""}</p>
            </div>
          )}

          <dl className="grid grid-cols-2 gap-x-4 gap-y-2 text-xs sm:grid-cols-3">
            <Meta k="Method" v={FACE_METHOD_LABEL[gen.faceMethod] ?? gen.faceMethod} testId="meta-method" />
            <Meta k="Size" v={`${gen.settings.width}×${gen.settings.height}`} />
            <Meta k="Steps" v={String(gen.settings.steps)} />
            <Meta k="Identity" v={gen.faceMethod === "prompt_only" ? "—" : gen.settings.identityStrength.toFixed(2)} testId="meta-identity" />
            <Meta k={multi ? "Seeds" : "Seed"} v={multi ? `${gen.seed}…+${gen.numImages - 1}` : String(gen.seed)} mono />
            {multi && <Meta k="Best match" v={best == null ? "—" : best.toFixed(2)} mono testId="best-match" />}
            {gen.timings.runMs != null && <Meta k="GPU time" v={fmtDuration(Math.round(gen.timings.runMs / 1000))} />}
            {gen.timings.totalMs != null && <Meta k="Total" v={fmtDuration(Math.round(gen.timings.totalMs / 1000))} />}
          </dl>

          <div className="mt-auto flex flex-wrap gap-2">
            {onReuse && (
              <Button variant="secondary" size="sm" onClick={() => onReuse(gen)}>
                <Copy className="h-3.5 w-3.5" /> Reuse settings
              </Button>
            )}
            {gen.status === "failed" && onRetry && (
              <Button variant="secondary" size="sm" onClick={() => onRetry(gen)}>
                <RotateCcw className="h-3.5 w-3.5" /> Try again
              </Button>
            )}
            {image && !multi && (
              <a href={image.url} target="_blank" rel="noreferrer" className="inline-flex h-8 items-center gap-1.5 rounded-lg px-3 text-xs text-muted hover:bg-surface-2 hover:text-fg">
                <ExternalLink className="h-3.5 w-3.5" /> Full size
              </a>
            )}
            {!active && (
              <Button variant="ghost" size="sm" onClick={remove} className="ml-auto">
                <Trash2 className="h-3.5 w-3.5" /> Delete
              </Button>
            )}
          </div>
        </div>
      </div>
    </article>
  );
}

function Meta({ k, v, mono, testId }: { k: string; v: string; mono?: boolean; testId?: string }) {
  return (
    <div className="min-w-0" data-testid={testId}>
      <dt className="text-subtle">{k}</dt>
      <dd className={cn("truncate text-fg", mono && "font-mono")} title={v}>
        {v}
      </dd>
    </div>
  );
}

export function StatusBadge({ gen }: { gen: Pick<Generation, "status"> }) {
  const map = {
    queued: { tone: "info", label: "Queued" },
    running: { tone: "accent", label: "Running" },
    succeeded: { tone: "ok", label: "Done" },
    failed: { tone: "bad", label: "Failed" },
    canceled: { tone: "neutral", label: "Canceled" },
  } as const;
  const m = map[gen.status];
  return (
    <Badge tone={m.tone} data-testid="status-badge">
      {m.label}
    </Badge>
  );
}
