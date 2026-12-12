"use client";
import { Check, Plus, Save } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { cn } from "@/components/ds/_internal/cn";
import { Avatar } from "@/components/ds/avatar/avatar";
import { Button } from "@/components/ds/button/button";
import { Card } from "@/components/ds/card/card";
import { Field } from "@/components/ds/field/field";
import { Input } from "@/components/ds/input/input";
import { notify } from "@/components/ds/toast/toast";
import { authClient, updateUser } from "@/lib/auth-client";
import { avatarPath, avatarPhotoId } from "@/lib/avatar";

/** One of the person's own accepted character photos (a 1-hour thumbnail link, for the picker only). */
export type AvatarChoice = { id: string; characterName: string; url: string };

export type ProfileFormProps = { name: string; email: string; image: string | null; choices: AvatarChoice[] };

const NAME_MAX = 100; // server/profile-rules.ts MAX_USER_NAME

/**
 * Name (saved with Better Auth's update-user), the email (read-only) and the profile photo: pick one of your own
 * character photos. `user.image` then holds the photo's fixed avatar path (lib/avatar.ts), never an expiring link.
 */
export function ProfileForm({ name: initialName, email, image, choices }: ProfileFormProps) {
  const router = useRouter();
  const [name, setName] = useState(initialName);
  const [saving, setSaving] = useState(false);
  const [picking, setPicking] = useState<string | null>(null);
  const current = avatarPhotoId(image);
  const trimmed = name.trim();
  const canSave = trimmed !== "" && trimmed !== initialName && [...trimmed].length <= NAME_MAX;

  /** Saves, then re-reads the session so the 5-minute cookie cache (the sidebar's name and photo) is fresh too. */
  async function save(body: { name?: string; image?: string | null }, ok: string): Promise<boolean> {
    const res = await updateUser(body);
    if (res.error) {
      notify.error("Could not save", { description: res.error.message ?? "Try again." });
      return false;
    }
    await authClient.getSession({ query: { disableCookieCache: true } }).catch(() => null);
    notify.success(ok);
    router.refresh();
    return true;
  }

  async function onSaveName(e: React.FormEvent) {
    e.preventDefault();
    if (!canSave) return;
    setSaving(true);
    if (await save({ name: trimmed }, "Name saved")) setName(trimmed);
    setSaving(false);
  }

  async function pick(photoId: string | null) {
    if (picking) return;
    setPicking(photoId ?? "none");
    await save({ image: photoId ? avatarPath(photoId) : null }, photoId ? "Profile photo updated" : "Profile photo removed");
    setPicking(null);
  }

  return (
    <>
      <Card padding="md">
        <form onSubmit={onSaveName} className="flex flex-col gap-4 sm:flex-row sm:items-start">
          <Avatar name={initialName || email} src={image} size="xl" testId="profile-avatar" className="border-accent/30 bg-accent-subtle text-accent-subtle-fg" />
          <div className="min-w-0 flex-1 space-y-3">
            <div className="flex items-end gap-2">
              <Field label="Name" id="profile-name" className="min-w-0 flex-1">
                <Input value={name} onChange={(e) => setName(e.target.value)} maxLength={NAME_MAX} autoComplete="name" testId="profile-name-input" />
              </Field>
              <Button type="submit" variant="secondary" leadingIcon={Save} loading={saving} disabled={!canSave} testId="profile-name-save">
                Save
              </Button>
            </div>
            <div>
              <p className="text-label uppercase text-muted">Email</p>
              <p className="mt-1 break-all text-sm text-fg" data-testid="account-email">
                {email}
              </p>
            </div>
          </div>
        </form>
      </Card>

      <Card padding="md" testId="avatar-picker">
        <div className="mb-3 flex items-center justify-between gap-3">
          <div className="min-w-0">
            <h2 className="text-sm font-medium text-fg">Profile photo</h2>
            <p className="text-caption text-muted">Pick one of your character photos. Only you see it.</p>
          </div>
          {image && (
            <Button variant="ghost" size="sm" onClick={() => pick(null)} loading={picking === "none"} testId="avatar-clear">
              Use initials
            </Button>
          )}
        </div>
        {choices.length === 0 ? (
          <p className="text-caption text-muted" data-testid="avatar-empty">
            No character photos yet.{" "}
            <Link href="/characters/new" className="inline-flex items-center gap-1 font-medium text-fg underline-offset-4 hover:underline focus-ring">
              <Plus aria-hidden className="h-3.5 w-3.5" /> Add a character
            </Link>
          </p>
        ) : (
          <ul className="grid grid-cols-4 gap-2 sm:grid-cols-6">
            {choices.map((c) => {
              const on = c.id === current;
              return (
                <li key={c.id}>
                  <button
                    type="button"
                    onClick={() => pick(c.id)}
                    disabled={!!picking}
                    aria-pressed={on}
                    aria-label={`Use this photo of ${c.characterName}`}
                    data-testid="avatar-choice"
                    data-photo-id={c.id}
                    className={cn(
                      "relative block aspect-square w-full overflow-hidden rounded-xl ring-1 ring-line transition-shadow duration-fast focus-ring disabled:opacity-60",
                      on ? "ring-2 ring-accent" : "hover:ring-line-control",
                    )}
                  >
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img src={c.url} alt="" loading="lazy" className="h-full w-full object-cover" />
                    {on && (
                      <span className="absolute right-1 top-1 grid h-5 w-5 place-items-center rounded-full bg-accent text-accent-fg">
                        <Check aria-hidden className="h-3 w-3" />
                      </span>
                    )}
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </Card>
    </>
  );
}
