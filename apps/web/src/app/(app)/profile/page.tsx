import { and, desc, eq } from "drizzle-orm";
import { KeyRound } from "lucide-react";
import { redirect } from "next/navigation";
import { characterPhotos, characters } from "@/db/schema";
import { Card, CardHeader } from "@/components/ds/card/card";
import { LinkButton } from "@/components/ds/link-button/link-button";
import { PageHeader } from "@/components/ds/page-header/page-header";
import { DeleteAccount } from "@/components/delete-account";
import { ProfileForm, type AvatarChoice } from "@/components/profile/profile-form";
import { deleteCheckFor } from "@/lib/account-delete";
import { oauthErrorMessage } from "@/lib/oauth-errors";
import { hasPassword } from "@/server/account-erasure";
import { getSession } from "@/server/auth";
import { db } from "@/server/db";
import { env } from "@/server/env";
import { isGoogleEnabled } from "@/server/google-auth";
import { presignGet } from "@/server/storage";

export const metadata = { title: "Profile" };

/** The pictures a person can use as their profile photo: their own accepted character photos, newest first. */
async function avatarChoices(userId: string): Promise<AvatarChoice[]> {
  const rows = await db
    .select({ id: characterPhotos.id, storageKey: characterPhotos.storageKey, analysis: characterPhotos.analysis, characterName: characters.name })
    .from(characterPhotos)
    .innerJoin(characters, eq(characters.id, characterPhotos.characterId))
    .where(and(eq(characters.userId, userId), eq(characterPhotos.status, "accepted")))
    .orderBy(desc(characterPhotos.createdAt), desc(characterPhotos.id))
    .limit(24);
  return Promise.all(rows.map(async (r) => ({ id: r.id, characterName: r.characterName, url: await presignGet(r.analysis?.thumbKey ?? r.storageKey) })));
}

export default async function ProfilePage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  // Fresh: right after a name or photo change the 5-minute cookie cache could still hold the old values.
  const session = await getSession(undefined, { fresh: true });
  if (!session) redirect("/sign-in");
  const googleOn = isGoogleEnabled(env());
  const [password, choices] = await Promise.all([hasPassword(session.user.id), avatarChoices(session.user.id)]);
  // A user with no password (Google sign-up) deletes with a fresh sign-in instead; the route checks it again.
  const check = deleteCheckFor(password, session.session.createdAt);
  // ?deleting=1: back from "Sign in with Google again" (with ?error=... when Google or Better Auth refused).
  const { deleting, error } = await searchParams;
  const reopen = deleting === "1" && check !== "password";
  const reauthError = reopen ? oauthErrorMessage(typeof error === "string" ? error : undefined) : null;
  return (
    <div className="max-w-2xl space-y-4">
      <PageHeader title="Profile" className="mb-5" />
      <ProfileForm name={session.user.name} email={session.user.email} image={session.user.image ?? null} choices={choices} />
      {googleOn && (
        <Card padding="md" className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0">
            <p className="text-sm font-medium text-fg">Google sign-in</p>
            <p className="text-caption text-muted">Sign in with Google as well as your password.</p>
          </div>
          <LinkButton href="/connect-google" variant="secondary" size="sm" leadingIcon={KeyRound} testId="profile-connect-google">
            Google sign-in
          </LinkButton>
        </Card>
      )}
      <Card padding="md" className="border-bad-border" testId="danger-zone">
        <CardHeader
          title={<span className="text-bad">Danger zone</span>}
          description="Delete your account and everything in it. This removes your characters, their photos and face data, every generated image and your history. It cannot be undone."
        />
        <DeleteAccount email={session.user.email} check={check} googleEnabled={googleOn} openOnLoad={reopen} initialError={reauthError} />
      </Card>
    </div>
  );
}
