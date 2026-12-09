import { CheckCircle2 } from "lucide-react";
import { headers } from "next/headers";
import { notFound } from "next/navigation";
import { Alert } from "@/components/ds/alert/alert";
import { Card } from "@/components/ds/card/card";
import { LinkButton } from "@/components/ds/link-button/link-button";
import { PageHeader } from "@/components/ds/page-header/page-header";
import { ConnectGoogleButton, GoogleLogo } from "@/components/google-button";
import { oauthErrorMessage } from "@/lib/oauth-errors";
import { auth, getSession } from "@/server/auth";
import { env } from "@/server/env";
import { isGoogleEnabled } from "@/server/google-auth";

export const metadata = { title: "Google sign-in" };

/**
 * Where every "connect Google" round trip ends (success or ?error=...), and the place a password user goes
 * to add Google sign-in (linked from the account card in the sidebar). The (app) layout already requires a
 * session. Without Google keys this page does not exist.
 */
export default async function ConnectGooglePage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  if (!isGoogleEnabled(env())) notFound();
  const { error } = await searchParams;
  const reqHeaders = await headers();
  const [session, accounts] = await Promise.all([getSession(reqHeaders), auth.api.listUserAccounts({ headers: reqHeaders })]);
  const linked = accounts.some((a) => a.providerId === "google");
  // A Google-only account (created by "Continue with Google") has no password row.
  const hasPassword = accounts.some((a) => a.providerId === "credential");
  const message = linked ? null : oauthErrorMessage(typeof error === "string" ? error : undefined);
  const email = session?.user.email ?? "";

  return (
    <div className="mx-auto max-w-lg">
      <PageHeader
        title="Google sign-in"
        subtitle={hasPassword ? "Sign in to ClipCart with Google as well as your password." : "This account signs in with Google."}
      />
      <Card padding="lg" className="space-y-5">
        {linked ? (
          <div className="flex items-start gap-3" data-testid="google-linked">
            <span className="grid h-9 w-9 shrink-0 place-items-center rounded-pill bg-ok-subtle text-ok-fg">
              <CheckCircle2 aria-hidden className="h-5 w-5" />
            </span>
            <div className="min-w-0">
              <p className="text-h3">Google is connected</p>
              <p className="mt-1 text-body text-muted" data-testid="google-linked-detail">
                {hasPassword
                  ? "You can now sign in with Google or with your email and password. Both open this same account."
                  : "You sign in to this account with Google. It has no ClipCart password."}
              </p>
            </div>
          </div>
        ) : (
          <>
            <div className="flex items-start gap-3">
              <span className="grid h-9 w-9 shrink-0 place-items-center rounded-pill border border-line bg-surface-2">
                <GoogleLogo />
              </span>
              <div className="min-w-0">
                <p className="text-h3">Connect your Google account</p>
                <p className="mt-1 text-body text-muted">
                  Use the Google account with the same email, <span className="break-all font-medium text-fg">{email}</span>. Google asks
                  you to confirm, then sends you back here.
                </p>
              </div>
            </div>
            {message && (
              <Alert tone="bad" testId="connect-google-error">
                {message}
              </Alert>
            )}
            <ConnectGoogleButton loginHint={email} label={message ? "Try connecting Google again" : "Connect Google"} />
          </>
        )}
        <LinkButton href="/create" variant="ghost" fullWidth>
          Back to Create
        </LinkButton>
      </Card>
    </div>
  );
}
