"use client";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, type ReactNode } from "react";
import { Alert } from "@/components/ds/alert/alert";
import { Button } from "@/components/ds/button/button";
import { Divider } from "@/components/ds/divider/divider";
import { Field } from "@/components/ds/field/field";
import { Input } from "@/components/ds/input/input";
import { notify } from "@/components/ds/toast/toast";
import { GoogleSignInButton, startGoogleLink } from "@/components/google-button";
import { signIn, signUp } from "@/lib/auth-client";
import { oauthErrorMessage } from "@/lib/oauth-errors";
import { HOME_HREF } from "@/lib/ui-config/nav";

export type AuthFormProps = {
  mode: "sign-in" | "sign-up";
  /** Decided on the server: true only when both GOOGLE_* values are set. Adds "Continue with Google". */
  googleEnabled?: boolean;
  /** The `?error=` code a Google round trip came back with (mapped to fixed text, never shown raw). */
  oauthError?: string;
  /**
   * Other ways in, shown at the top of the form with an "or" divider. Defaults to "Continue with
   * Google" (testid auth-google) when Google is on; nothing is shown when it is empty.
   */
  extraActions?: ReactNode;
};

export function AuthForm({ mode, googleEnabled = false, oauthError, extraActions }: AuthFormProps) {
  const router = useRouter();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(() => oauthErrorMessage(oauthError));
  const signingUp = mode === "sign-up";
  // Google found a password account with this email: after the password sign-in, connect Google next.
  const linkAfterSignIn = googleEnabled && mode === "sign-in" && oauthError === "account_not_linked";
  const extra = extraActions ?? (googleEnabled && !linkAfterSignIn ? <GoogleSignInButton onError={setError} /> : null);

  async function onSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setError(null);
    const f = new FormData(e.currentTarget);
    const email = String(f.get("email") ?? "").trim();
    const password = String(f.get("password") ?? "");
    setLoading(true);
    const res = signingUp
      ? await signUp.email({ email, password, name: String(f.get("name") ?? "").trim() || email.split("@")[0] })
      : await signIn.email({ email, password });
    if (res.error) {
      setLoading(false);
      let msg = res.error.message ?? "Could not sign you in.";
      if (googleEnabled && res.error.code?.startsWith("USER_ALREADY_EXISTS")) {
        msg += " If you signed up with Google, use Continue with Google.";
      }
      setError(msg);
      notify.error(signingUp ? "Sign-up failed" : "Sign-in failed", {
        description: `${msg}${res.error.code ? ` — ${res.error.code}` : ""}`,
      });
      return;
    }
    if (linkAfterSignIn) {
      notify.success("Signed in. Now confirm your Google account.");
      await startGoogleLink(router, email); // Goes to Google, or to /connect-google with the error shown.
      return;
    }
    router.replace(HOME_HREF);
    router.refresh();
  }

  return (
    <div className="space-y-6">
      <div className="space-y-1.5">
        <h1 className="text-h2">{signingUp ? "Create your account" : "Welcome back"}</h1>
        <p className="text-body text-muted">{signingUp ? "Email and password. Takes ten seconds." : "Sign in to your studio."}</p>
      </div>

      <form onSubmit={onSubmit} className="space-y-5" data-testid={`${mode}-form`}>
        {extra && (
          <div className="space-y-5">
            <div className="space-y-2">{extra}</div>
            <Divider label="or" />
          </div>
        )}
        {signingUp && (
          <Field label="Name" id="name">
            <Input name="name" testId="auth-name" autoComplete="name" placeholder="Your name" maxLength={60} />
          </Field>
        )}
        <Field label="Email" id="email">
          <Input name="email" testId="auth-email" type="email" autoComplete="email" required placeholder="you@example.com" />
        </Field>
        <Field label="Password" id="password" hint={signingUp ? "At least 8 characters" : undefined}>
          <Input
            testId="auth-password"
            name="password"
            type="password"
            required
            minLength={8}
            autoComplete={signingUp ? "new-password" : "current-password"}
            placeholder="••••••••"
          />
        </Field>
        {error && (
          <Alert tone="bad">
            {/* The test id sits on a bare <p> holding only the text (a server-HTML spec matches it exactly). */}
            <p data-testid="auth-error">{error}</p>
          </Alert>
        )}
        {linkAfterSignIn && (
          <p className="text-caption text-muted" data-testid="link-after-sign-in">
            After you sign in we send you to Google once to confirm it is you. Then Google sign-in works for this account too.
          </p>
        )}
        <Button type="submit" fullWidth size="lg" loading={loading} testId="auth-submit">
          {signingUp ? "Create account" : linkAfterSignIn ? "Sign in and connect Google" : "Sign in"}
        </Button>
      </form>

      <p className="text-center text-body text-muted">
        {signingUp ? "Already have an account? " : "New here? "}
        <Link className="rounded font-medium text-fg underline-offset-4 hover:underline focus-ring" href={signingUp ? "/sign-in" : "/sign-up"}>
          {signingUp ? "Sign in" : "Create an account"}
        </Link>
      </p>
    </div>
  );
}
