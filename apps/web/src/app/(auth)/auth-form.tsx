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
import { signIn, signUp } from "@/lib/auth-client";

export type AuthFormProps = {
  mode: "sign-in" | "sign-up";
  /**
   * Other ways in, shown above the email form with an "or" divider (e.g. a "Continue with Google"
   * button, testid auth-google). Nothing is shown when it is empty.
   */
  extraActions?: ReactNode;
};

export function AuthForm({ mode, extraActions }: AuthFormProps) {
  const router = useRouter();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const signingUp = mode === "sign-up";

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
      const msg = res.error.message ?? "Could not sign you in.";
      setError(msg);
      notify.error(signingUp ? "Sign-up failed" : "Sign-in failed", {
        description: `${msg}${res.error.code ? ` — ${res.error.code}` : ""}`,
      });
      return;
    }
    router.replace("/create");
    router.refresh();
  }

  return (
    <div className="space-y-6">
      <div className="space-y-1.5">
        <h1 className="text-h2">{signingUp ? "Create your account" : "Welcome back"}</h1>
        <p className="text-body text-muted">{signingUp ? "Email and password. Takes ten seconds." : "Sign in to your studio."}</p>
      </div>

      {extraActions && (
        <div className="space-y-6">
          <div className="space-y-2">{extraActions}</div>
          <Divider label="or" />
        </div>
      )}

      <form onSubmit={onSubmit} className="space-y-5" data-testid={`${mode}-form`}>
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
        {error && <Alert tone="bad">{error}</Alert>}
        <Button type="submit" fullWidth size="lg" loading={loading} testId="auth-submit">
          {signingUp ? "Create account" : "Sign in"}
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
