import { redirect } from "next/navigation";
import { Card, CardHeader } from "@/components/ds/card/card";
import { PageHeader } from "@/components/ds/page-header/page-header";
import { DeleteAccount } from "@/components/delete-account";
import { deleteCheckFor } from "@/lib/account-delete";
import { oauthErrorMessage } from "@/lib/oauth-errors";
import { hasPassword } from "@/server/account-erasure";
import { getSession } from "@/server/auth";
import { env } from "@/server/env";
import { isGoogleEnabled } from "@/server/google-auth";

export const metadata = { title: "Account · ClipCart" };

export default async function AccountPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const session = await getSession();
  if (!session) redirect("/sign-in");
  // A user with no password (Google sign-up) deletes with a fresh sign-in instead; the route checks it again.
  const check = deleteCheckFor(await hasPassword(session.user.id), session.session.createdAt);
  // ?deleting=1: back from "Sign in with Google again" (with ?error=... when Google or Better Auth refused).
  const { deleting, error } = await searchParams;
  const reopen = deleting === "1" && check !== "password";
  const reauthError = reopen ? oauthErrorMessage(typeof error === "string" ? error : undefined) : null;
  return (
    <div className="max-w-2xl">
      <PageHeader title="Account" subtitle="Your sign-in details and your data." />
      <Card padding="lg">
        <p className="text-label uppercase text-muted">Email</p>
        <p className="mt-1 break-all text-body text-fg" data-testid="account-email">
          {session.user.email}
        </p>
      </Card>
      <Card padding="lg" className="mt-6 border-bad-border" testId="danger-zone">
        <CardHeader
          title={<span className="text-bad">Danger zone</span>}
          description="Delete your account and everything in it. This removes your characters, their photos and face data, every generated image and your history. It cannot be undone."
        />
        <DeleteAccount
          email={session.user.email}
          check={check}
          googleEnabled={isGoogleEnabled(env())}
          openOnLoad={reopen}
          initialError={reauthError}
        />
      </Card>
    </div>
  );
}
