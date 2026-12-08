"use client";
import { Loader2, RotateCw } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/misc";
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
        : photos.failed > 0
          ? { tone: "bad" as const, text: "Photo check failed: press Re-check" }
          : { tone: "warn" as const, text: "Needs at least one accepted photo" };

  async function reanalyze() {
    setBusy(true);
    try {
      await api(`/api/v1/characters/${character.id}/photos/analyze`, { method: "POST", json: {} });
      toast.success("Checking the photos again");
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
      <Badge tone={status.tone} data-testid="readiness-state" data-state={readiness.state}>
        {readiness.state === "analyzing" && <Loader2 className="h-2.5 w-2.5 animate-spin" aria-hidden />}
        {status.text}
      </Badge>
      <span className="text-xs text-muted" data-testid="readiness-counts">
        {photos.accepted} accepted · {photos.rejected} rejected · {checking} checking · {photos.holdout} holdout
        {photos.failed > 0 && ` · ${photos.failed} check failed`}
      </span>
      {photos.total > 0 && (
        <Button variant="ghost" size="sm" onClick={reanalyze} loading={busy} data-testid="reanalyze-all" title="Run the face check on every photo again">
          {!busy && <RotateCw className="h-3 w-3" />} Re-analyze all
        </Button>
      )}
      <p className="basis-full text-xs leading-relaxed text-subtle" data-testid="readiness-note">
        {photos.holdout > 0
          ? `Scores use ${photos.holdout} held-out photo${photos.holdout === 1 ? "" : "s"}; ${train} photo${train === 1 ? "" : "s"} can be the face reference.`
          : "Scores compare against your accepted photos (one in four is held out once you have 4 or more)."}{" "}
        LoRA training needs {LORA_MIN_ACCEPTED_PHOTOS} accepted photos ({Math.min(photos.accepted, LORA_MIN_ACCEPTED_PHOTOS)}/
        {LORA_MIN_ACCEPTED_PHOTOS}).
      </p>
    </>
  );
}
