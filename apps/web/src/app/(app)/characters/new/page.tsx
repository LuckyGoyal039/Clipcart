"use client";
import { Check, CircleHelp } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { Button } from "@/components/ds/button/button";
import { Card } from "@/components/ds/card/card";
import { Field } from "@/components/ds/field/field";
import { IconButton } from "@/components/ds/icon-button/icon-button";
import { Input } from "@/components/ds/input/input";
import { PageHeader } from "@/components/ds/page-header/page-header";
import { Popover } from "@/components/ds/popover/popover";
import { notify } from "@/components/ds/toast/toast";
import { ConsentCheckbox } from "@/components/consent-checkbox";
import { PhotoDropzone, PhotoUploadGrid } from "@/components/photo-uploader";
import { usePhotoUploads } from "@/hooks/use-photo-uploads";
import { api, toastError } from "@/lib/api";
import type { Character } from "@/lib/api-types";
import { CONSENT_VERSION, MAX_PHOTOS_PER_CHARACTER } from "@/lib/schemas";

const TIPS = ["One person per photo, face clearly visible", "Front-facing and a few angles", "Good light, no sunglasses or heavy filters", "Different days and outfits help"];

/** Photo tips behind a small "?" next to the Photos label (keeps the page on one laptop screen). */
function PhotoTips() {
  return (
    <Popover label="Photo tips" testId="photo-tips" trigger={<IconButton icon={CircleHelp} label="Photo tips" size="sm" testId="photo-tips-button" />}>
      <ul className="space-y-2">
        {TIPS.map((t) => (
          <li key={t} className="flex gap-2 text-body text-muted">
            <Check aria-hidden className="mt-0.5 h-4 w-4 shrink-0 text-ok" /> {t}
          </li>
        ))}
      </ul>
      <p className="mt-3 text-caption text-muted">
        Photos are checked automatically for one clear face of the same person. One accepted photo is enough to start; LoRA training needs 10.
      </p>
    </Popover>
  );
}

export default function NewCharacterPage() {
  const router = useRouter();
  const uploads = usePhotoUploads();
  const [name, setName] = useState("");
  const [consent, setConsent] = useState(false);
  const [busy, setBusy] = useState<null | "creating" | "uploading">(null);
  const [created, setCreated] = useState<Character | null>(null);

  const ready = uploads.items.filter((i) => i.status === "ready").length;
  const preparing = uploads.items.some((i) => i.status === "resizing");
  const canSubmit = name.trim().length > 0 && consent && ready > 0 && !preparing && !busy;
  const missing = !name.trim() ? "Add a name" : !consent ? "Confirm consent" : preparing ? "Preparing photos…" : "Add at least one photo";

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!canSubmit) return;
    try {
      let character = created;
      if (!character) {
        setBusy("creating");
        character = await api<Character>("/api/v1/characters", {
          method: "POST",
          json: { name: name.trim(), consent: { accepted: true, version: CONSENT_VERSION } },
        });
        setCreated(character);
      }
      setBusy("uploading");
      const photos = await uploads.uploadAll(character.id);
      if (photos.length === 0) {
        notify.error("No photos were uploaded", { description: "Check the failed files and try again." });
        setBusy(null);
        return;
      }
      notify.success(`${character.name} was created`, { description: `${photos.length} photo${photos.length === 1 ? "" : "s"} uploaded. Checking the faces now.` });
      router.push(`/characters/${character.id}`);
    } catch (err) {
      toastError(err);
      setBusy(null);
    }
  }

  return (
    <form onSubmit={onSubmit} className="mx-auto max-w-3xl">
      <PageHeader breadcrumbs={[{ label: "Characters", href: "/characters" }, { label: "New character" }]} title="New character" className="mb-5" />

      <Card padding="md" className="space-y-4">
        <Field label="Name" id="char-name" aside={<span className="font-mono text-caption text-muted">{name.length}/60</span>} required>
          <Input testId="character-name-input" value={name} maxLength={60} onChange={(e) => setName(e.target.value)} placeholder="e.g. Asha" disabled={Boolean(created)} />
        </Field>

        <ConsentCheckbox checked={consent} onChange={setConsent} disabled={Boolean(created)} />

        <section aria-labelledby="photos-label" className="space-y-2">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1">
              <h2 id="photos-label" className="text-label uppercase text-muted">
                Photos
              </h2>
              <PhotoTips />
            </div>
            <span className="font-mono text-caption text-muted">
              {uploads.items.length}/{MAX_PHOTOS_PER_CHARACTER}
            </span>
          </div>
          <PhotoDropzone onFiles={uploads.addFiles} disabled={busy !== null || uploads.items.length >= MAX_PHOTOS_PER_CHARACTER} />
          <PhotoUploadGrid items={uploads.items} onRemove={busy ? undefined : uploads.remove} />
        </section>

        <div className="flex flex-wrap items-center justify-end gap-3 border-t border-line pt-4">
          {!canSubmit && !busy && <p className="text-caption text-muted">{missing}</p>}
          <Button type="submit" disabled={!canSubmit} loading={busy !== null} testId="create-character">
            {busy === "creating" ? "Creating…" : busy === "uploading" ? "Uploading photos…" : "Create character"}
          </Button>
        </div>
      </Card>
    </form>
  );
}
