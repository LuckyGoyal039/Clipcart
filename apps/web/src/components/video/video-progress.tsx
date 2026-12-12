"use client";
import { X } from "lucide-react";
import { useEffect, useState } from "react";
import { cn } from "@/components/ds/_internal/cn";
import { Button } from "@/components/ds/button/button";
import { Progress } from "@/components/ds/progress/progress";
import { StatusBadge } from "@/components/ds/status-badge/status-badge";
import { Stepper } from "@/components/ds/stepper/stepper";
import { WorkerJobNote } from "@/components/worker-job-note";
import { GENERATION_STATUS } from "@/lib/ui-config/generation-status";
import { stepsFor } from "@/lib/ui-config/video-options";
import { stagesFor, type VideoKind, type VideoStage, type VideoStatus } from "@/lib/video-types";

export type VideoProgressProps = {
  /** talking adds the "Making the voice" step (default animate: V2's steps). */
  kind?: VideoKind;
  status: VideoStatus;
  stage: VideoStage;
  progress: number;
  queuePosition: number | null;
  /** ISO time the video was created (the elapsed timer starts here). */
  createdAt: string;
  /** Shown while queued; absent = no Cancel button. */
  onCancel?: () => void;
  canceling?: boolean;
  /** Fixed clock for stories and tests (ms since epoch). */
  now?: number;
  className?: string;
};

export const QUEUED_HINT =
  "Videos are made on a cloud GPU that starts when needed. If none picks this up in 30 minutes it fails and does not count against your limit.";
export const TALKING_QUEUED_HINT =
  "A cloud worker makes the voice first, then the clip. If none picks this up in 30 minutes it fails and does not count against your limit.";

function elapsed(fromIso: string, now: number): string {
  const s = Math.max(0, Math.floor((now - Date.parse(fromIso)) / 1000));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`;
}

/** Live progress of a queued or running video: status, stage stepper, bar, queue position, timer, Cancel. */
export function VideoProgress({ kind = "animate", status, stage, progress, queuePosition, createdAt, onCancel, canceling, now: fixedNow, className }: VideoProgressProps) {
  const [tick, setTick] = useState(() => fixedNow ?? Date.now());
  useEffect(() => {
    if (fixedNow !== undefined) return;
    const t = setInterval(() => setTick(Date.now()), 1000);
    return () => clearInterval(t);
  }, [fixedNow]);
  const now = fixedNow ?? tick;
  const current = Math.max(0, stagesFor(kind).indexOf(stage));
  const queued = status === "queued";
  const caption = queued
    ? `${queuePosition ? `Position ${queuePosition} in the queue · ` : ""}waiting ${elapsed(createdAt, now)}`
    : `${progress}% · ${elapsed(createdAt, now)}`;
  return (
    <div className={cn("space-y-4", className)} data-testid="video-progress" data-status={status} data-stage={stage}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <StatusBadge status={status} config={GENERATION_STATUS} size="md" testId="video-status" />
        {queued && onCancel && (
          <Button variant="secondary" size="sm" leadingIcon={X} loading={canceling} onClick={onCancel} testId="video-cancel">
            Cancel
          </Button>
        )}
      </div>
      <Stepper steps={stepsFor(kind)} current={current} state={stage === "done" ? "done" : "active"} label="Video progress" testId="video-stepper" />
      <Progress label="Video progress" value={queued ? undefined : progress} caption={caption} testId="video-progress-bar" />
      {queued && <p className="text-caption text-muted">{kind === "talking" ? TALKING_QUEUED_HINT : QUEUED_HINT}</p>}
      <WorkerJobNote active={queued} />
    </div>
  );
}
