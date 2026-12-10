"use client";
import { useEffect, useRef, useState } from "react";
import { api } from "@/lib/api";
import { TERMINAL_LORA_STATUSES, type Lora } from "@/lib/api-types";

export const isTraining = (l: Pick<Lora, "status">) => !TERMINAL_LORA_STATUSES.includes(l.status);

/**
 * Live status of one LoRA (same rhythm as useGeneration): poll GET every 2 s, every 4 s once it is older than
 * 30 s, pause while the tab is hidden, stop at ready / failed / canceled. Calls onFinish once at the end.
 * `initial` is the newest LoRA from the list; setLora shows a just-created one before the list reloads.
 */
export function useLora(initial: Lora | null, characterId: string, onFinish?: (l: Lora) => void) {
  const [polled, setLora] = useState<Lora | null>(null);
  // A polled or just-created LoRA wins over the list's copy, but only for this character.
  const lora = polled && polled.characterId === characterId && (!initial || polled.id === initial.id || polled.createdAt >= initial.createdAt)
    ? polled
    : initial;
  const ref = useRef(lora);
  const finishRef = useRef(onFinish);
  useEffect(() => {
    ref.current = lora;
    finishRef.current = onFinish;
  });

  const active = Boolean(lora && isTraining(lora));
  useEffect(() => {
    if (!active) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;
    let inFlight = false;
    const delay = () => (ref.current && Date.now() - Date.parse(ref.current.createdAt) < 30_000 ? 2000 : 4000);

    const tick = async () => {
      const cur = ref.current;
      if (stopped || inFlight || !cur) return;
      if (document.hidden) return; // resumes on visibilitychange
      inFlight = true;
      try {
        const next = await api<Lora>(`/api/v1/characters/${characterId}/loras/${cur.id}`);
        if (stopped) return;
        setLora(next);
        if (!isTraining(next)) {
          stopped = true;
          finishRef.current?.(next);
          return;
        }
      } catch {
        // transient error: keep polling
      } finally {
        inFlight = false;
      }
      if (!stopped) timer = setTimeout(tick, delay());
    };
    const onVisible = () => {
      if (!document.hidden && !stopped) {
        clearTimeout(timer);
        void tick();
      }
    };
    document.addEventListener("visibilitychange", onVisible);
    timer = setTimeout(tick, delay());
    return () => {
      stopped = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [lora?.id, active, characterId]);

  return [lora, setLora] as const;
}
