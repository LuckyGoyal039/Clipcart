"use client";
import { ChevronDown, Clock, Copy, ExternalLink, Maximize2, RotateCcw, Trash2, X } from "lucide-react";
import Link from "next/link";
import { useEffect, useId, useState } from "react";
import { cn } from "@/components/ds/_internal/cn";
import { Alert } from "@/components/ds/alert/alert";
import { Badge } from "@/components/ds/badge/badge";
import { Button, buttonVariants } from "@/components/ds/button/button";
import { Card } from "@/components/ds/card/card";
import { ConfirmDialog } from "@/components/ds/dialog/confirm-dialog";
import { iconButtonVariants } from "@/components/ds/icon-button/icon-button";
import { ImageFrame } from "@/components/ds/image-frame/image-frame";
import { Progress } from "@/components/ds/progress/progress";
import { StatusBadge } from "@/components/ds/status-badge/status-badge";
import { Stepper } from "@/components/ds/stepper/stepper";
import { notify } from "@/components/ds/toast/toast";
import { ImageScoreBadge } from "@/components/score";
import { WorkerJobNote } from "@/components/worker-job-note";
import { fmtDuration, isActive, useElapsed, useGeneration } from "@/hooks/use-generation";
import { api, toastError } from "@/lib/api";
import { FACE_METHOD_LABEL, type Generation, type GenerationStage } from "@/lib/api-types";
import { GENERATION_STATUS } from "@/lib/ui-config/generation-status";

/** `label` is the live status line; `short` names the step in the stage rail. */
export const STAGES: { id: GenerationStage; label: string; short: string }[] = [
  { id: "queued", label: "In queue", short: "Queue" },
  { id: "starting_gpu", label: "Waking the GPU", short: "GPU" },
  { id: "loading_model", label: "Loading the model", short: "Model" },
  { id: "generating", label: "Generating", short: "Generate" },
  { id: "scoring", label: "Scoring the face", short: "Score" },
  { id: "uploading", label: "Saving", short: "Save" },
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

/** The generation's status pill (test id status-badge). */
export function GenerationStatusBadge({ gen }: { gen: Pick<Generation, "status"> }) {
  return <StatusBadge status={gen.status} config={GENERATION_STATUS} testId="status-badge" />;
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
          : "Next in line. Usually 1-4 min."
      : elapsed > 240
        ? "Taking longer than usual. The GPU is still working on it."
        : `Usually 1-4 min${gen.numImages > 1 ? " per image" : ""}. You can leave this page; it keeps going.`;
  const n = gen.numImages;
  const current = Math.min(gen.images.length + 1, n); // the image being made now
  const label =
    gen.status === "queued" && gen.images.length > 0
      ? "Retrying the remaining images"
      : gen.stage === "generating" && n > 1
        ? `Generating · image ${current} of ${n}${gen.progress > 0 ? ` · ${gen.progress}%` : ""}`
        : `${STAGES[Math.min(idx, STAGES.length - 1)].label}${gen.stage === "generating" && gen.progress > 0 ? ` · ${gen.progress}%` : ""}`;

  return (
    <div className="space-y-4 rounded-card border border-line bg-bg-elev p-4" data-testid="live-progress" data-status={gen.status} data-stage={gen.stage}>
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
        <div className="flex min-w-0 items-center gap-2.5">
          <span aria-hidden className="relative flex h-2.5 w-2.5 shrink-0">
            <span className="absolute inline-flex h-full w-full animate-ping rounded-pill bg-accent opacity-60 motion-reduce:hidden" />
            <span className="relative inline-flex h-2.5 w-2.5 rounded-pill bg-accent" />
          </span>
          <span className="text-sm font-medium" data-testid="stage-label">
            {label}
          </span>
          {gen.status === "queued" && gen.queuePosition != null && (
            <Badge tone="info" testId="queue-position">
              #{gen.queuePosition} in queue
            </Badge>
          )}
        </div>
        <span className="flex items-center gap-1.5 rounded-pill bg-surface-2 px-2 py-0.5 font-mono text-caption tabular-nums text-muted" data-testid="elapsed">
          <Clock aria-hidden className="h-3.5 w-3.5" /> {fmtDuration(elapsed)}
        </span>
      </div>
      <Progress
        label="Generation progress"
        value={gen.status === "queued" || gen.progress <= 0 ? undefined : gen.progress}
      />
      <Stepper
        label="Stages"
        steps={STAGES.map((s) => ({ id: s.id, label: s.short }))}
        current={Math.min(idx, STAGES.length - 1)}
        state={idx >= STAGES.length ? "done" : "active"}
        orientation="vertical"
        className="grid grid-cols-2 gap-x-4 gap-y-2 @md:grid-cols-3"
      />
      <WorkerJobNote active={gen.status === "queued" || gen.stage === "starting_gpu"} />
      <div className="flex items-center justify-between gap-3">
        <p className="text-caption text-muted">{hint}</p>
        {gen.status === "queued" && onCancel && (
          <Button variant="ghost" size="sm" onClick={onCancel} loading={canceling} leadingIcon={X}>
            Cancel
          </Button>
        )}
      </div>
    </div>
  );
}

/** Delete confirmation, plural for several images ("its 3 images"). */
export function deleteQuestion(gen: Pick<Generation, "images">): string {
  const k = gen.images.length;
  return k === 0 ? "Delete this generation?" : k === 1 ? "Delete this generation and its image?" : `Delete this generation and its ${k} images?`;
}

/** "Delete" button that asks first (ConfirmDialog), then deletes the generation. */
export function DeleteGenerationButton({ gen, onDeleted, className }: { gen: Generation; onDeleted: () => void; className?: string }) {
  return (
    <ConfirmDialog
      title={deleteQuestion(gen)}
      description="This cannot be undone."
      confirmLabel="Delete"
      tone="danger"
      testId="confirm-delete"
      onConfirm={async () => {
        try {
          await api(`/api/v1/generations/${gen.id}`, { method: "DELETE" });
        } catch (e) {
          toastError(e);
          throw e;
        }
        onDeleted();
      }}
      trigger={
        <Button variant="ghost" size="sm" leadingIcon={Trash2} className={className}>
          Delete
        </Button>
      }
    />
  );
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
  const ratio = { width: gen.settings.width, height: gen.settings.height };
  return (
    <div className="grid grid-cols-2 gap-2" data-testid="results-grid">
      {Array.from({ length: gen.numImages }, (_, p) => {
        const img = byPos.get(p);
        if (img)
          return (
            <a
              key={p}
              href={img.url}
              target="_blank"
              rel="noreferrer"
              className="group block rounded-xl focus-ring"
              data-testid="result-image"
              data-position={p}
            >
              {/* Named by this text plus the visible score (WCAG 2.5.3: the name contains the visible label). */}
              <span className="sr-only">Image {p + 1}, full size, </span>
              <ImageFrame
                src={img.thumbnailUrl}
                alt=""
                ratio={ratio}
                radius="md"
                reveal
                className="ring-1 ring-line transition-shadow duration-fast group-hover:ring-line-control"
                topLeft={gen.characterId ? <ImageScoreBadge image={img} size="sm" compact /> : undefined}
              />
            </a>
          );
        return active ? (
          <ImageFrame key={p} alt="" ratio={ratio} radius="md" state="loading" data-testid="result-pending" data-position={p} />
        ) : (
          <div
            key={p}
            className="grid place-items-center rounded-xl border border-dashed border-line-strong text-caption text-muted"
            style={{ aspectRatio: `${ratio.width} / ${ratio.height}` }}
            data-testid="result-missing"
            data-position={p}
          >
            Not made
          </div>
        );
      })}
    </div>
  );
}

/** A succeeded generation that made fewer images than asked (the worker records why). */
export function PartialNotice({ gen }: { gen: Generation }) {
  if (gen.status !== "succeeded" || !gen.error) return null;
  return (
    <Alert tone="warn" title={gen.error.message} testId="partial-notice">
      <span className="font-mono text-caption">{gen.error.code}</span>
    </Alert>
  );
}

/** A failed generation's error, with its code. */
export function GenerationError({ gen, showRetryable }: { gen: Generation; showRetryable?: boolean }) {
  if (gen.status !== "failed") return null;
  return (
    <Alert tone="bad" title={gen.error?.message ?? "The generation failed."} testId="generation-error">
      <span className="font-mono text-caption">
        {gen.error?.code ?? "INTERNAL"}
        {showRetryable && gen.error?.retryable ? " · retryable" : ""}
      </span>
    </Alert>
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
      notify.success(
        g.numImages > 1
          ? g.images.length < g.numImages
            ? `${g.images.length} of ${g.numImages} images are ready`
            : `Your ${g.numImages} images are ready`
          : "Your image is ready",
        { description: g.prompt.slice(0, 80) },
      );
    else if (g.status === "failed") notify.error("Generation failed", { description: `${g.error?.message ?? ""} — ${g.error?.code ?? "INTERNAL"}` });
  });
  useDoneTitle(gen);
  const [canceling, setCanceling] = useState(false);
  const [loaded, setLoaded] = useState(false);
  // The settings panel (method, size, steps, seed, timings) stays behind "Details": most people only need the image.
  const [details, setDetails] = useState(false);
  const detailsId = useId();
  const image = gen.images[0];
  const active = isActive(gen);
  const multi = gen.numImages > 1;
  const best = bestScore(gen);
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

  return (
    <Card asChild padding="none" className="@container animate-fade-up overflow-hidden">
      <article data-testid="generation-card" data-generation-id={gen.id} data-status={gen.status} data-stage={gen.stage}>
        <div className="grid @xl:grid-cols-[minmax(0,20rem)_minmax(0,1fr)]">
          <div className="p-3 @md:p-4">
            {multi ? (
              <ResultsGrid gen={gen} />
            ) : image ? (
              <ImageFrame
                src={image.url}
                alt={gen.prompt}
                ratio={ratio}
                className="ring-1 ring-line"
                slotProps={{ img: { "data-testid": "generated-image", className: loaded ? "animate-reveal" : "opacity-0" } }}
                imgProps={{ onLoad: () => setLoaded(true) }}
                topLeft={loaded && gen.characterId ? <ImageScoreBadge image={image} className="animate-fade-up" /> : undefined}
              />
            ) : active ? (
              <ImageFrame alt="" ratio={ratio} state="loading" />
            ) : (
              <ImageFrame alt="" ratio={ratio} state={gen.status === "failed" ? "error" : "empty"} errorLabel="No image: the generation failed" />
            )}
          </div>

          <div className="flex min-w-0 flex-col gap-4 border-t border-line p-4 @md:p-5 @xl:border-l @xl:border-t-0">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0 space-y-2">
                <div className="flex flex-wrap items-center gap-1.5">
                  <GenerationStatusBadge gen={gen} />
                  {gen.characterName && <Badge>{gen.characterName}</Badge>}
                </div>
                <p className="line-clamp-3 text-base leading-relaxed text-fg wrap-anywhere" title={gen.prompt}>
                  {gen.prompt}
                </p>
                {gen.negativePrompt && <p className="line-clamp-1 text-caption text-muted wrap-anywhere">Avoid: {gen.negativePrompt}</p>}
              </div>
              <Link
                href={`/generations/${gen.id}`}
                className={cn(buttonVariants({ variant: "ghost" }), iconButtonVariants({ size: "md" }))}
                aria-label="Open details"
                title="Open details"
              >
                <Maximize2 aria-hidden />
              </Link>
            </div>

            {active && <LiveProgress gen={gen} onCancel={cancel} canceling={canceling} />}
            <PartialNotice gen={gen} />
            <GenerationError gen={gen} showRetryable />

            {gen.timings.totalMs != null && (
              <p className="flex items-center gap-1.5 text-caption text-muted" data-testid="took">
                <Clock aria-hidden className="h-3.5 w-3.5" /> Took {fmtDuration(Math.round(gen.timings.totalMs / 1000))}
              </p>
            )}

            <div>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => setDetails((d) => !d)}
                aria-expanded={details}
                aria-controls={details ? detailsId : undefined}
                testId="details-toggle"
              >
                Details
                <ChevronDown aria-hidden className={cn("transition-transform duration-fast", details && "rotate-180")} />
              </Button>
              {details && (
                <dl id={detailsId} className="grid grid-cols-2 gap-x-4 gap-y-3 rounded-card bg-surface-sunken p-3 @md:grid-cols-3" data-testid="generation-details">
                  <Meta k="Method" v={FACE_METHOD_LABEL[gen.faceMethod] ?? gen.faceMethod} testId="meta-method" />
                  <Meta k="Size" v={`${gen.settings.width}×${gen.settings.height}`} />
                  <Meta k="Steps" v={String(gen.settings.steps)} />
                  <Meta k="Identity" v={gen.faceMethod === "prompt_only" ? "—" : gen.settings.identityStrength.toFixed(2)} testId="meta-identity" />
                  <Meta k={multi ? "Seeds" : "Seed"} v={multi ? `${gen.seed}…+${gen.numImages - 1}` : String(gen.seed)} mono />
                  {multi && <Meta k="Best match" v={best == null ? "—" : best.toFixed(2)} mono testId="best-match" />}
                  {gen.timings.runMs != null && <Meta k="GPU time" v={fmtDuration(Math.round(gen.timings.runMs / 1000))} />}
                  {gen.timings.totalMs != null && <Meta k="Total" v={fmtDuration(Math.round(gen.timings.totalMs / 1000))} />}
                </dl>
              )}
            </div>

            <div className="mt-auto flex flex-wrap items-center gap-2">
              {onReuse && (
                <Button variant="secondary" size="sm" leadingIcon={Copy} onClick={() => onReuse(gen)} testId="make-another">
                  Make another like this
                </Button>
              )}
              {gen.status === "failed" && onRetry && (
                <Button variant="secondary" size="sm" leadingIcon={RotateCcw} onClick={() => onRetry(gen)}>
                  Try again
                </Button>
              )}
              {image && !multi && (
                <a href={image.url} target="_blank" rel="noreferrer" className={buttonVariants({ variant: "ghost", size: "sm" })}>
                  <ExternalLink aria-hidden /> Full size
                </a>
              )}
              {!active && <DeleteGenerationButton gen={gen} onDeleted={() => onDeleted?.(gen.id)} className="ml-auto" />}
            </div>
          </div>
        </div>
      </article>
    </Card>
  );
}

function Meta({ k, v, mono, testId }: { k: string; v: string; mono?: boolean; testId?: string }) {
  return (
    <div className="min-w-0" data-testid={testId}>
      <dt className="text-caption text-muted">{k}</dt>
      <dd className={cn("truncate text-sm text-fg", mono && "font-mono")} title={v}>
        {v}
      </dd>
    </div>
  );
}
