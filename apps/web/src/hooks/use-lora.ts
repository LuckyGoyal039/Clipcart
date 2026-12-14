"use client";
import { useCallback, useState } from "react";
import { useLiveQuery } from "@/hooks/use-live-query";
import { TERMINAL_LORA_STATUSES, type Lora } from "@/lib/api-types";

export const isTraining = (l: Pick<Lora, "status">) => !TERMINAL_LORA_STATUSES.includes(l.status);

/**
 * Live status of one LoRA (same rhythm as useGeneration, through useLiveQuery): poll GET every 2 s, every 4 s once it
 * is older than 30 s, pause while the tab is hidden, stop at ready / failed / canceled. Calls onFinish once at the end.
 * `initial` is the newest LoRA from the list; setLora shows a just-created one before the list reloads.
 */
export function useLora(initial: Lora | null, characterId: string, onFinish?: (l: Lora) => void) {
  const [created, setCreated] = useState<Lora | null>(null);
  // A just-created LoRA wins over the list's copy, but only for this character and only while it is the newest.
  const base =
    created && created.characterId === characterId && (!initial || created.id === initial.id || created.createdAt >= initial.createdAt)
      ? created
      : initial;
  const { data, setData } = useLiveQuery(base ? `/api/v1/characters/${characterId}/loras/${base.id}` : null, base, isTraining, {
    since: (l) => l.createdAt,
    onFinish,
  });

  const setLora = useCallback(
    (l: Lora | null) => {
      setCreated(l);
      if (l && base?.id === l.id) setData(l); // same LoRA already watched: show the new copy at once
    },
    [base?.id, setData],
  );

  return [data, setLora] as const;
}
