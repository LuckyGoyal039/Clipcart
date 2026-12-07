"use client";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Field, Input } from "@/components/ui/field";
import { signIn, signUp } from "@/lib/auth-client";

export function AuthForm({ mode }: { mode: "sign-in" | "sign-up" }) {
  const router = useRouter();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function onSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setError(null);
    const f = new FormData(e.currentTarget);
    const email = String(f.get("email") ?? "").trim();
    const password = String(f.get("password") ?? "");
    setLoading(true);
    const res =
      mode === "sign-up"
        ? await signUp.email({ email, password, name: String(f.get("name") ?? "").trim() || email.split("@")[0] })
        : await signIn.email({ email, password });
    if (res.error) {
      setLoading(false);
      const msg = res.error.message ?? "Could not sign you in.";
      setError(msg);
      toast.error(mode === "sign-up" ? "Sign-up failed" : "Sign-in failed", {
        description: `${msg}${res.error.code ? ` — ${res.error.code}` : ""}`,
      });
      return;
    }
    router.replace("/create");
    router.refresh();
  }

  return (
    <form onSubmit={onSubmit} className="space-y-5" data-testid={`${mode}-form`}>
      <div>
        <h1 className="text-xl font-semibold tracking-tight">{mode === "sign-up" ? "Create your account" : "Welcome back"}</h1>
        <p className="mt-1 text-sm text-muted">
          {mode === "sign-up" ? "Email and password. Takes ten seconds." : "Sign in to your studio."}
        </p>
      </div>
      {mode === "sign-up" && (
        <Field label="Name" htmlFor="name">
          <Input id="name" name="name" data-testid="auth-name" autoComplete="name" placeholder="Your name" maxLength={60} />
        </Field>
      )}
      <Field label="Email" htmlFor="email">
        <Input id="email" name="email" data-testid="auth-email" type="email" autoComplete="email" required placeholder="you@example.com" />
      </Field>
      <Field label="Password" htmlFor="password" hint={mode === "sign-up" ? "8+ characters" : undefined}>
        <Input
          id="password"
          data-testid="auth-password"
          name="password"
          type="password"
          required
          minLength={8}
          autoComplete={mode === "sign-up" ? "new-password" : "current-password"}
          placeholder="••••••••"
        />
      </Field>
      {error && (
        <p role="alert" className="rounded-lg border border-bad/30 bg-bad/10 px-3 py-2 text-sm text-bad">
          {error}
        </p>
      )}
      <Button type="submit" className="w-full" size="lg" loading={loading} data-testid="auth-submit">
        {mode === "sign-up" ? "Create account" : "Sign in"}
      </Button>
      <p className="text-center text-sm text-muted">
        {mode === "sign-up" ? (
          <>
            Already have an account?{" "}
            <Link className="text-fg underline-offset-4 hover:underline" href="/sign-in">
              Sign in
            </Link>
          </>
        ) : (
          <>
            New here?{" "}
            <Link className="text-fg underline-offset-4 hover:underline" href="/sign-up">
              Create an account
            </Link>
          </>
        )}
      </p>
    </form>
  );
}
