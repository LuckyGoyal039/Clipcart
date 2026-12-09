"use client";
import { AlertTriangle, CheckCircle2, Loader2, RotateCw } from "lucide-react";
import { useState } from "react";
import { Badge } from "@/components/ds/badge/badge";
import { Button } from "@/components/ds/button/button";
import { notify } from "@/components/ds/toast/toast";
import { api, toastError } from "@/lib/api";
import type { Character } from "@/lib/api-types";
import { LORA_MIN_ACCEPTED_PHOTOS } from "@/lib/schemas";

/**
 * Readiness summary for the character header: one status line, the photo counts, what the
 * accepted photos are used for, and a "Re-analyze all" button. Renders inline items so it flows
 * in the header's badge row.
 */
export function CharacterReadiness({ character, onReanalyzed }: { character: Character; onReanalyzed: () => void }) {
  const [busy, setBusy] = useState(false);
  const { photos, readiness } = character;
  const checking = photos.analyzing;
  const status =
    readiness.state === "ready"
      ? { tone: "ok" as const, text: checking > 0 ? `Ready to generate · checking ${checking}` : "Ready to generate" }
      : readiness.state === "analyzing"
        ? { tone: "warn" as const, text: `Checking ${checking} photo${checking === 1 ? "" : "s"}…` }
        : { tone: "warn" as const, text: "Needs at least one accepted photo" };

  async function reanalyze() {
    setBusy(true);
    try {
      await api(`/api/v1/characters/${character.id}/photos/analyze`, { method: "POST", json: {} });
      notify.success("Checking the photos again");
      onReanalyzed();
    } catch (e) {
      toastError(e);
    } finally {
      setBusy(false);
    }
  }

  const train = photos.accepted - photos.holdout;
  return (
    <>
      <Badge
        tone={status.tone}
        size="md"
        icon={readiness.state === "analyzing" ? Loader2 : readiness.state === "ready" ? CheckCircle2 : AlertTriangle}
        iconMotion={readiness.state === "analyzing" ? "spin" : undefined}
        testId="readiness-state"
        data-state={readiness.state}
      >
        {status.text}
      </Badge>
      <span className="text-caption text-muted" data-testid="readiness-counts">
        {photos.accepted} accepted · {photos.rejected} rejected · {checking} checking · {photos.holdout} holdout
      </span>
      {photos.total > 0 && (
        <Button variant="ghost" size="sm" leadingIcon={RotateCw} onClick={reanalyze} loading={busy} testId="reanalyze-all" title="Run the face check on every photo again">
          Re-analyze all
        </Button>
      )}
      <p className="basis-full text-caption text-muted" data-testid="readiness-note">
        {photos.holdout > 0
          ? `Scores use ${photos.holdout} held-out photo${photos.holdout === 1 ? "" : "s"}; ${train} photo${train === 1 ? "" : "s"} can be the face reference.`
          : "Scores compare against your accepted photos (one in four is held out once you have 4 or more)."}{" "}
        LoRA training needs {LORA_MIN_ACCEPTED_PHOTOS} accepted photos ({Math.min(photos.accepted, LORA_MIN_ACCEPTED_PHOTOS)}/
        {LORA_MIN_ACCEPTED_PHOTOS}).
      </p>
    </>
  );
}
