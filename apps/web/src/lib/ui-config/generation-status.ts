import { Ban, CheckCircle2, Clock, Loader2, XCircle } from "lucide-react";
import type { StatusConfig } from "@/components/ds/status-badge/status-badge";
import type { GenerationStatus } from "@/lib/api-types";

export type GenerationStatusKey = GenerationStatus;

/** How each generation status looks everywhere (gallery cards, detail page, filters). */
export const GENERATION_STATUS: StatusConfig<GenerationStatus> = {
  queued: { label: "Queued", tone: "neutral", icon: Clock },
  running: { label: "Running", tone: "info", icon: Loader2, pulse: true },
  succeeded: { label: "Done", tone: "ok", icon: CheckCircle2 },
  failed: { label: "Failed", tone: "bad", icon: XCircle },
  canceled: { label: "Canceled", tone: "neutral", icon: Ban },
};
