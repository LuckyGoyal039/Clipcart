import { Loader2 } from "lucide-react";
import { Badge } from "@/components/ui/misc";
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
  unreadable: { label: "Can't read file", fix: "Upload a JPEG, PNG or WebP photo, at least 256 px on each side." },
};

/** Status of one photo's face check. data-* attributes are the stable test hooks. */
export function PhotoStatusBadge({ photo }: { photo: Photo }) {
  const common = {
    "data-testid": "photo-status",
    "data-status": photo.status,
    "data-reason": photo.rejectReason ?? "",
    className: "max-w-full",
  };
  if (photo.status === "uploaded" && photo.analysisError) {
    return (
      <Badge tone="bad" {...common} data-error={photo.analysisError} title="The face check failed. Press Re-check to try again.">
        <span className="truncate">Check failed</span>
      </Badge>
    );
  }
  if (photo.status === "uploaded" || photo.status === "pending_upload") {
    return (
      <Badge tone="warn" {...common} title="Waiting for the face check">
        <span className="truncate">Queued</span>
      </Badge>
    );
  }
  if (photo.status === "analyzing") {
    return (
      <Badge tone="warn" {...common} title="The face check is running">
        <Loader2 className="h-2.5 w-2.5 shrink-0 animate-spin" aria-hidden />
        <span className="truncate">Checking</span>
      </Badge>
    );
  }
  if (photo.status === "accepted") {
    return (
      <span className="inline-flex max-w-full items-center gap-1">
        <Badge tone="ok" {...common} title="One clear face of this person">
          <span className="truncate">OK</span>
        </Badge>
        {photo.role === "holdout" && (
          <Badge title="Kept aside to score generated images; never used as the face reference" data-testid="photo-holdout">
            Holdout
          </Badge>
        )}
      </span>
    );
  }
  const text = photo.rejectReason ? REJECT_TEXT[photo.rejectReason] : null;
  return (
    <Badge tone="bad" {...common} title={text ? `${text.label}. ${text.fix}` : "Rejected"}>
      <span className="truncate">{text?.label ?? "Rejected"}</span>
    </Badge>
  );
}

/** True while a photo waits for, or is in, the face check. */
export const isChecking = (p: Pick<Photo, "status" | "analysisError">) =>
  p.status === "analyzing" || (p.status === "uploaded" && !p.analysisError);
