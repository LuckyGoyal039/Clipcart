import { AlertCircle, Check, Clock, Loader2, XCircle } from "lucide-react";
import type { StatusConfig } from "@/components/ds/status-badge/status-badge";
import type { Photo, RejectReason } from "@/lib/api-types";

/** What each reject reason means to a person, and how to fix it (shown as the tooltip). */
export const REJECT_TEXT: Record<RejectReason, { label: string; fix: string }> = {
  no_face: { label: "No face found", fix: "Use a photo where the face is clearly visible." },
  multiple_faces: { label: "More than one face", fix: "Crop the photo so only this person is in it." },
  face_too_small: { label: "Face too small", fix: "Use a closer photo: the face should fill more of the frame." },
  too_blurry: { label: "Too blurry", fix: "Use a sharper photo (steady camera, good light)." },
  duplicate: { label: "Duplicate", fix: "Another photo is the same picture, so this one adds nothing. You can delete it." },
  different_person: {
    label: "Looks like a different person",
    fix: "Most photos of this character show someone else. Delete this one, or add more photos of the same person.",
  },
  unreadable: { label: "Can't read file", fix: "Upload a JPEG, PNG or WebP photo." },
  too_small: { label: "Photo too small (at least 256 × 256 px)", fix: "Use a bigger photo: at least 256 px on each side." },
};

/** What a photo's face check looks like. One key per distinct badge (rejections by reason). */
export type PhotoBadgeKey = "check_failed" | "queued" | "checking" | "ok" | "rejected" | `rejected:${RejectReason}`;

const rejected = Object.fromEntries(
  (Object.keys(REJECT_TEXT) as RejectReason[]).map((r) => [`rejected:${r}`, { label: REJECT_TEXT[r].label, tone: "bad", icon: XCircle }]),
) as Record<`rejected:${RejectReason}`, { label: string; tone: "bad"; icon: typeof XCircle }>;

/** Badge labels are e2e contracts ("OK", "Queued", "Checking", "Check failed", the reject labels). */
export const PHOTO_STATUS: StatusConfig<PhotoBadgeKey> = {
  check_failed: { label: "Check failed", tone: "bad", icon: AlertCircle },
  queued: { label: "Queued", tone: "warn", icon: Clock },
  checking: { label: "Checking", tone: "warn", icon: Loader2, pulse: true, motion: "spin" },
  ok: { label: "OK", tone: "ok", icon: Check },
  rejected: { label: "Rejected", tone: "bad", icon: XCircle },
  ...rejected,
};

export function photoBadgeKey(p: Pick<Photo, "status" | "analysisError" | "rejectReason">): PhotoBadgeKey {
  if (p.status === "uploaded" && p.analysisError) return "check_failed";
  if (p.status === "uploaded" || p.status === "pending_upload") return "queued";
  if (p.status === "analyzing") return "checking";
  if (p.status === "accepted") return "ok";
  return p.rejectReason ? `rejected:${p.rejectReason}` : "rejected";
}

/** The badge's tooltip (an e2e contract for rejections: the reason's fix). */
/** Why a check failed, by the code the worker or the web wrote (analysis.error). */
const CHECK_FAILED_TEXT: Record<string, string> = {
  TIMEOUT: "No photo checker picked this up within 30 minutes. Press Re-check to try again.",
  BUDGET_EXHAUSTED: "The cloud GPU budget was used up, so the check did not run. Press Re-check once it resets.",
  SERVICE_PAUSED: "Photo checks are paused by the site owner. Press Re-check later.",
};

export function photoBadgeTitle(p: Pick<Photo, "status" | "analysisError" | "rejectReason">): string {
  const k = photoBadgeKey(p);
  if (k === "check_failed") return CHECK_FAILED_TEXT[p.analysisError ?? ""] ?? "The face check failed. Press Re-check to try again.";
  if (k === "queued") return "Waiting for the face check";
  if (k === "checking") return "The face check is running";
  if (k === "ok") return "One clear face of this person";
  const text = p.rejectReason ? REJECT_TEXT[p.rejectReason] : null;
  return text ? `${text.label}. ${text.fix}` : "Rejected";
}

/** True while a photo waits for, or is in, the face check. */
export const isChecking = (p: Pick<Photo, "status" | "analysisError">) => p.status === "analyzing" || (p.status === "uploaded" && !p.analysisError);
