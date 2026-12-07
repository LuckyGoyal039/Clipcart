"use client";
import { ArrowLeft, Check, ShieldCheck } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { toast } from "sonner";
import { PhotoDropzone, UploadGrid } from "@/components/photo-dropzone";
import { Button } from "@/components/ui/button";
import { Field, Input } from "@/components/ui/field";
import { Card } from "@/components/ui/misc";
import { usePhotoUploads } from "@/hooks/use-photo-uploads";
import { api, toastError } from "@/lib/api";
import type { Character } from "@/lib/api-types";
import { cn } from "@/lib/cn";
import { CONSENT_VERSION } from "@/lib/schemas";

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
        toast.error("No photos were uploaded", { description: "Check the failed files and try again." });
        setBusy(null);
        return;
      }
      toast.success(`${character.name} was created`, { description: `${photos.length} photo${photos.length === 1 ? "" : "s"} uploaded. Checking the faces now.` });
      router.push(`/characters/${character.id}`);
    } catch (err) {
      toastError(err);
      setBusy(null);
    }
  }

  return (
    <form onSubmit={onSubmit} className="mx-auto max-w-4xl">
      <Link href="/characters" className="mb-6 inline-flex items-center gap-1.5 text-sm text-muted hover:text-fg">
        <ArrowLeft className="h-4 w-4" /> Characters
      </Link>
      <h1 className="text-2xl font-semibold tracking-tight md:text-3xl">New character</h1>
      <p className="mt-1.5 text-sm text-muted">Name them, confirm consent, and add a few photos. Photos are checked automatically; the best accepted photo is used as the face reference.</p>

      <div className="mt-8 grid gap-6 lg:grid-cols-[1fr_280px]">
        <div className="space-y-6">
          <Card className="space-y-5 p-6">
            <Field label="Name" htmlFor="char-name" hint={`${name.length}/60`}>
              <Input
                id="char-name"
                data-testid="character-name-input"
                value={name}
                maxLength={60}
                onChange={(e) => setName(e.target.value)}
                placeholder="e.g. Asha"
                disabled={Boolean(created)}
                required
              />
            </Field>

            <label
              className={cn(
                "flex cursor-pointer gap-3 rounded-xl border p-4 transition",
                consent ? "border-ok/40 bg-ok/5" : "border-line bg-bg-elev hover:border-line-strong",
              )}
            >
              <input
                type="checkbox"
                className="peer sr-only"
                checked={consent}
                onChange={(e) => setConsent(e.target.checked)}
                disabled={Boolean(created)}
                data-testid="consent-checkbox"
              />
              <span
                className={cn(
                  "mt-0.5 grid h-5 w-5 shrink-0 place-items-center rounded-md border transition peer-focus-visible:ring-2 peer-focus-visible:ring-accent",
                  consent ? "border-ok bg-ok text-bg" : "border-line-strong",
                )}
              >
                {consent && <Check className="h-3.5 w-3.5" strokeWidth={3} />}
              </span>
              <span className="text-sm leading-relaxed">
                <span className="flex items-center gap-1.5 font-medium">
                  <ShieldCheck className="h-4 w-4 text-ok" /> I have permission to use this person&apos;s face
                </span>
                <span className="mt-1 block text-muted">
                  These photos are of me, or of someone who agreed to have AI images made of them. I will not use ClipCart
                  to impersonate, harass or deceive anyone. I can delete this character and all its photos and images at
                  any time.
                </span>
                <span className="mt-1.5 block font-mono text-[11px] text-subtle">Consent version {CONSENT_VERSION}</span>
              </span>
            </label>
          </Card>

          <Card className="space-y-5 p-6">
            <div className="flex items-baseline justify-between">
              <h2 className="text-sm font-semibold">Photos</h2>
              <span className="text-xs text-subtle">{uploads.items.length}/20</span>
            </div>
            <PhotoDropzone onFiles={uploads.addFiles} disabled={busy !== null || uploads.items.length >= 20} />
            <UploadGrid items={uploads.items} onRemove={busy ? undefined : uploads.remove} />
          </Card>
        </div>

        <aside className="space-y-4">
          <Card className="p-5">
            <h3 className="text-sm font-semibold">Photo tips</h3>
            <ul className="mt-3 space-y-2.5">
              {TIPS.map((t) => (
                <li key={t} className="flex gap-2 text-sm text-muted">
                  <Check className="mt-0.5 h-4 w-4 shrink-0 text-ok" /> {t}
                </li>
              ))}
            </ul>
            <p className="mt-4 text-xs leading-relaxed text-subtle">
              Photos are checked automatically for one clear face of the same person. One accepted photo is enough to start; LoRA training needs 10.
            </p>
          </Card>
          <Button type="submit" size="lg" className="w-full" disabled={!canSubmit} loading={busy !== null} data-testid="create-character">
            {busy === "creating" ? "Creating…" : busy === "uploading" ? "Uploading photos…" : "Create character"}
          </Button>
          {!canSubmit && !busy && (
            <p className="text-center text-xs text-subtle">
              {!name.trim() ? "Add a name" : !consent ? "Confirm consent" : preparing ? "Preparing photos…" : "Add at least one photo"}
            </p>
          )}
        </aside>
      </div>
    </form>
  );
}
