"use client";
import { Check, ShieldCheck } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { Button } from "@/components/ds/button/button";
import { Card, CardHeader } from "@/components/ds/card/card";
import { Checkbox } from "@/components/ds/checkbox/checkbox";
import { Field } from "@/components/ds/field/field";
import { Input } from "@/components/ds/input/input";
import { PageHeader } from "@/components/ds/page-header/page-header";
import { notify } from "@/components/ds/toast/toast";
import { PhotoDropzone, PhotoUploadGrid } from "@/components/photo-uploader";
import { usePhotoUploads } from "@/hooks/use-photo-uploads";
import { api, toastError } from "@/lib/api";
import type { Character } from "@/lib/api-types";
import { CONSENT_VERSION, MAX_PHOTOS_PER_CHARACTER } from "@/lib/schemas";

const TIPS = ["One person per photo, face clearly visible", "Front-facing and a few angles", "Good light, no sunglasses or heavy filters", "Different days and outfits help"];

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
    <form onSubmit={onSubmit} className="mx-auto max-w-5xl">
      <PageHeader
        breadcrumbs={[{ label: "Characters", href: "/characters" }, { label: "New character" }]}
        title="New character"
        subtitle="Name them, confirm consent, and add a few photos. Photos are checked automatically; the best accepted photo is used as the face reference."
      />

      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_18rem]">
        <div className="min-w-0 space-y-6">
          <Card padding="lg" className="space-y-5">
            <CardHeader title="Who is this?" description="Their name, and your confirmation that they agreed." />
            <Field label="Name" id="char-name" aside={<span className="font-mono text-caption text-muted">{name.length}/60</span>} required>
              <Input testId="character-name-input" value={name} maxLength={60} onChange={(e) => setName(e.target.value)} placeholder="e.g. Asha" disabled={Boolean(created)} />
            </Field>

            <div className="rounded-control border border-line bg-bg-elev p-4 transition-colors duration-fast has-[:checked]:border-ok-border has-[:checked]:bg-ok-subtle">
              <Checkbox
                testId="consent-checkbox"
                checked={consent}
                onChange={(e) => setConsent(e.target.checked)}
                disabled={Boolean(created)}
                label={
                  <span className="flex items-center gap-1.5 font-medium">
                    <ShieldCheck aria-hidden className="h-4 w-4 shrink-0 text-ok" /> I have permission to use this person&apos;s face
                  </span>
                }
                description={
                  <>
                    These photos are of me, or of someone who agreed to have AI images made of them. I will not use ClipCart to impersonate,
                    harass or deceive anyone. I can delete this character and all its photos and images at any time.
                    <span className="mt-1.5 block font-mono">Consent version {CONSENT_VERSION}</span>
                  </>
                }
              />
            </div>
          </Card>

          <Card padding="lg" className="space-y-5">
            <CardHeader
              title="Photos"
              description="A few clear photos of the same person."
              actions={
                <span className="font-mono text-caption text-muted">
                  {uploads.items.length}/{MAX_PHOTOS_PER_CHARACTER}
                </span>
              }
            />
            <PhotoDropzone onFiles={uploads.addFiles} disabled={busy !== null || uploads.items.length >= MAX_PHOTOS_PER_CHARACTER} />
            <PhotoUploadGrid items={uploads.items} onRemove={busy ? undefined : uploads.remove} />
          </Card>
        </div>

        <aside aria-label="Photo tips" className="space-y-4 lg:sticky lg:top-6 lg:self-start">
          <Card variant="sunken">
            <h2 className="text-h3">Photo tips</h2>
            <ul className="mt-3 space-y-2.5">
              {TIPS.map((t) => (
                <li key={t} className="flex gap-2 text-body text-muted">
                  <Check aria-hidden className="mt-0.5 h-4 w-4 shrink-0 text-ok" /> {t}
                </li>
              ))}
            </ul>
            <p className="mt-4 text-caption text-muted">
              Photos are checked automatically for one clear face of the same person. One accepted photo is enough to start; LoRA training
              needs 10.
            </p>
          </Card>
          <Button type="submit" size="lg" fullWidth disabled={!canSubmit} loading={busy !== null} testId="create-character">
            {busy === "creating" ? "Creating…" : busy === "uploading" ? "Uploading photos…" : "Create character"}
          </Button>
          {!canSubmit && !busy && <p className="text-center text-caption text-muted">{missing}</p>}
        </aside>
      </div>
    </form>
  );
}
