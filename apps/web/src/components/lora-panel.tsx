"use client";
import { Brain } from "lucide-react";
import { useState } from "react";
import type { Option } from "@/components/ds/_internal/types";
import { Badge } from "@/components/ds/badge/badge";
import { Button } from "@/components/ds/button/button";
import { Card, CardHeader } from "@/components/ds/card/card";
import { Progress } from "@/components/ds/progress/progress";
import { SegmentedControl } from "@/components/ds/segmented-control/segmented-control";
import { useApi } from "@/hooks/use-api";
import { isTraining, useLora } from "@/hooks/use-lora";
import { api, toastError } from "@/lib/api";
import type { Character, Lora, Me } from "@/lib/api-types";
import { LORA_CONFIG, LORA_PRESETS, type LoraPresetName } from "@/lib/lora";
import { useGuest } from "@/components/guest";
import { GUEST_COPY } from "@/lib/ui-config/guest";

const STATUS_TONE = { queued: "info", training: "accent", ready: "ok", failed: "bad", canceled: "neutral" } as const;
const PRESET_LABEL: Record<LoraPresetName, string> = { quick: "Quick", standard: "Standard" };
const PRESET_OPTIONS: Option<LoraPresetName>[] = LORA_PRESETS.map((p) => {
  const cfg = LORA_CONFIG.presets[p];
  return {
    value: p,
    label: `${PRESET_LABEL[p]} · about ${cfg.estMinutes} min · about $${cfg.estUsd}`,
    testId: `lora-preset-${p}`,
  };
});

/** Why the Train button is off, or null when it can be pressed. */
function trainBlockedReason(me: Me | undefined, c: Character, latest: Lora | null, guest: boolean): string | null {
  if (guest) return GUEST_COPY.noticeTitle("train a LoRA");
  if (!me) return "Checking…";
  if (!me.features?.loraTraining) return "LoRA training is locked until the cloud GPU is switched on";
  if (!me.generationEnabled) return "GPU work is switched off right now";
  // The cloud gate (owner's pause, budget used up, cloud GPU unavailable), the same rule as the training POST.
  if (me.capacity && me.capacity.state !== "ok") return me.capacity.message ?? "The cloud GPU cannot take work right now";
  if (latest && isTraining(latest)) return "A training is already running";
  if (me.usageToday.loraTrainings >= me.limits.loraTrainingsPerDay)
    return `Daily limit reached (${me.limits.loraTrainingsPerDay} trainings) · resets 00:00 UTC`;
  if (c.photos.analyzing > 0) return "Photos are still being checked";
  if (!c.readiness.canTrainLora)
    return `Needs ${LORA_CONFIG.minAccepted} accepted photos (${c.photos.accepted} now), ${LORA_CONFIG.minTrain} of them not held out`;
  return null;
}

/** Train a LoRA for this character and follow its progress. */
export function LoraPanel({ character, onChanged }: { character: Character; onChanged?: () => void }) {
  const { data: me, reload: reloadMe } = useApi<Me>("/api/v1/me");
  const { data: list, reload: reloadList } = useApi<{ data: Lora[] }>(`/api/v1/characters/${character.id}/loras`);
  const [preset, setPreset] = useState<LoraPresetName>(LORA_CONFIG.defaultPreset);
  const [submitting, setSubmitting] = useState(false);
  const [lora, setLora] = useLora(list?.data[0] ?? null, character.id, () => {
    void reloadMe();
    onChanged?.();
  });

  const blocked = trainBlockedReason(me, character, lora, useGuest());

  async function train() {
    if (blocked || submitting) return;
    setSubmitting(true);
    try {
      const created = await api<Lora>(`/api/v1/characters/${character.id}/loras`, {
        method: "POST",
        headers: { "Idempotency-Key": crypto.randomUUID() },
        json: { baseModel: "sdxl", preset },
      });
      setLora(created);
      void reloadList();
      void reloadMe();
    } catch (e) {
      toastError(e);
      void reloadMe();
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Card className="h-fit space-y-4" testId="lora-panel">
      <CardHeader
        title={
          <span className="inline-flex items-center gap-2">
            <Brain aria-hidden className="h-4 w-4 text-muted" /> LoRA training
          </span>
        }
        description="Teaches the model this person from their accepted photos. Then the LoRA methods appear in the composer."
        className="mb-0"
        actions={
          lora && (
            <Badge tone={STATUS_TONE[lora.status]} testId="lora-status">
              {lora.status}
            </Badge>
          )
        }
      />
      <SegmentedControl label="Training preset" options={PRESET_OPTIONS} value={preset} onValueChange={setPreset} className="flex-wrap" />
      <div className="flex flex-wrap items-center gap-3">
        <Button size="sm" onClick={train} disabled={Boolean(blocked)} loading={submitting} testId="lora-train">
          Train LoRA
        </Button>
        {blocked && (
          <span className="text-caption text-warn" data-testid="lora-blocked">
            {blocked}
          </span>
        )}
      </div>
      {lora && (
        <div className="space-y-1.5 text-caption" data-testid="lora-latest">
          {lora.status === "training" || lora.status === "queued" ? (
            <Progress
              label="LoRA training progress"
              value={lora.progress}
              slotProps={{ bar: { "data-testid": "lora-progress" } }}
              caption={
                <span className="font-mono" data-testid="lora-steps">
                  step {lora.step ?? 0}/{lora.totalSteps ?? "?"} · {lora.progress}%
                </span>
              }
            />
          ) : lora.status === "ready" ? (
            <div className="text-muted">
              Ready · trained on {lora.photoCount} photos{lora.costUsd ? ` · $${lora.costUsd}` : ""}
            </div>
          ) : lora.error ? (
            <div className="text-bad" data-testid="lora-error">
              {lora.error.message} ({lora.error.code})
            </div>
          ) : null}
        </div>
      )}
    </Card>
  );
}
