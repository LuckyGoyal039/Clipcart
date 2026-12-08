"use client";
import { Brain } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/misc";
import { useApi } from "@/hooks/use-api";
import { isTraining, useLora } from "@/hooks/use-lora";
import { api, toastError } from "@/lib/api";
import type { Character, Lora, Me } from "@/lib/api-types";
import { cn } from "@/lib/cn";
import { LORA_CONFIG, LORA_PRESETS, type LoraPresetName } from "@/lib/lora";

const STATUS_TONE = { queued: "info", training: "accent", ready: "ok", failed: "bad", canceled: "neutral" } as const;
const PRESET_LABEL: Record<LoraPresetName, string> = { quick: "Quick", standard: "Standard" };

/** Why the Train button is off, or null when it can be pressed. */
function trainBlockedReason(me: Me | undefined, c: Character, latest: Lora | null): string | null {
  if (!me) return "Checking…";
  if (!me.features?.loraTraining) return "LoRA training is locked until the cloud GPU is switched on";
  if (!me.generationEnabled) return "GPU work is switched off right now";
  if (latest && isTraining(latest)) return "A training is already running";
  if (me.usageToday.loraTrainings >= me.limits.loraTrainingsPerDay)
    return `Daily limit reached (${me.limits.loraTrainingsPerDay} trainings) · resets 00:00 UTC`;
  if (c.photos.analyzing > 0) return "Photos are still being checked";
  if (!c.readiness.canTrainLora)
    return `Needs ${LORA_CONFIG.minAccepted} accepted photos (${c.photos.accepted} now), ${LORA_CONFIG.minTrain} of them not held out`;
  return null;
}

/** Train a LoRA for this character and follow its progress. Restyled later by the design system track. */
export function LoraPanel({ character, onChanged }: { character: Character; onChanged?: () => void }) {
  const { data: me, reload: reloadMe } = useApi<Me>("/api/v1/me");
  const { data: list, reload: reloadList } = useApi<{ data: Lora[] }>(`/api/v1/characters/${character.id}/loras`);
  const [preset, setPreset] = useState<LoraPresetName>(LORA_CONFIG.defaultPreset);
  const [submitting, setSubmitting] = useState(false);
  const [lora, setLora] = useLora(list?.data[0] ?? null, character.id, () => {
    void reloadMe();
    onChanged?.();
  });

  const blocked = trainBlockedReason(me, character, lora);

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
    <section className="rounded-3xl border border-line bg-surface p-4" data-testid="lora-panel">
      <div className="mb-3 flex items-center gap-2">
        <Brain className="h-4 w-4 text-muted" />
        <h2 className="text-sm font-semibold">LoRA training</h2>
        {lora && (
          <Badge tone={STATUS_TONE[lora.status]} data-testid="lora-status">
            {lora.status}
          </Badge>
        )}
      </div>
      <p className="mb-3 text-xs text-muted">
        Teaches the model this person from their accepted photos. Then the LoRA methods appear in the composer.
      </p>
      <div className="mb-3 flex flex-wrap gap-1.5" role="radiogroup" aria-label="Training preset">
        {LORA_PRESETS.map((p) => {
          const cfg = LORA_CONFIG.presets[p];
          return (
            <button
              key={p}
              type="button"
              role="radio"
              aria-checked={preset === p}
              onClick={() => setPreset(p)}
              className={cn(
                "rounded-lg border px-2.5 py-1.5 text-left text-xs transition",
                preset === p ? "border-accent/50 bg-accent/10 text-fg" : "border-line text-muted hover:text-fg",
              )}
              data-testid={`lora-preset-${p}`}
            >
              {PRESET_LABEL[p]} · about {cfg.estMinutes} min · about ${cfg.estUsd}
            </button>
          );
        })}
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <Button size="sm" onClick={train} disabled={Boolean(blocked)} loading={submitting} data-testid="lora-train">
          Train LoRA
        </Button>
        {blocked && (
          <span className="text-xs text-warn" data-testid="lora-blocked">
            {blocked}
          </span>
        )}
      </div>
      {lora && (
        <div className="mt-4 space-y-1.5 text-xs" data-testid="lora-latest">
          {lora.status === "training" || lora.status === "queued" ? (
            <>
              <progress className="h-2 w-full" max={100} value={lora.progress} data-testid="lora-progress" />
              <div className="font-mono text-muted" data-testid="lora-steps">
                step {lora.step ?? 0}/{lora.totalSteps ?? "?"} · {lora.progress}%
              </div>
            </>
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
    </section>
  );
}
