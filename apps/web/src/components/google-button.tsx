"use client";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/cn";
import { linkSocial, signIn } from "@/lib/auth-client";
import { TOO_MANY_REQUESTS_MESSAGE } from "@/lib/oauth-errors";

/** Google's four-colour "G" (brand colours on purpose; readable on light and dark surfaces). */
export function GoogleLogo({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 48 48" aria-hidden="true" className={cn("h-5 w-5 shrink-0", className)} data-testid="google-logo">
      <path fill="#FFC107" d="M43.6 20.5H42V20H24v8h11.3C33.7 32.7 29.2 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.9 1.2 8 3.1l5.7-5.7C34 6.1 29.3 4 24 4 12.9 4 4 12.9 4 24s8.9 20 20 20 20-8.9 20-20c0-1.2-.1-2.3-.4-3.5z" />
      <path fill="#FF3D00" d="m6.3 14.7 6.6 4.8C14.7 15.1 19 12 24 12c3.1 0 5.9 1.2 8 3.1l5.7-5.7C34 6.1 29.3 4 24 4 16.3 4 9.7 8.3 6.3 14.7z" />
      <path fill="#4CAF50" d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2C29.2 35.1 26.7 36 24 36c-5.2 0-9.6-3.3-11.3-7.9l-6.5 5C9.5 39.6 16.2 44 24 44z" />
      <path fill="#1976D2" d="M43.6 20.5H42V20H24v8h11.3c-.8 2.2-2.2 4.2-4.1 5.6l6.2 5.2C37 39.2 44 34 44 24c0-1.2-.1-2.3-.4-3.5z" />
    </svg>
  );
}

/**
 * A busy flag for a button that leaves the page: a ref blocks a double click before React re-renders, and
 * the flag resets when the person comes back from Google with the browser's Back button (bfcache).
 */
function useBusy() {
  const [busy, setBusyState] = useState(false);
  const ref = useRef(false);
  useEffect(() => {
    const onShow = (e: PageTransitionEvent) => {
      if (!e.persisted) return;
      ref.current = false;
      setBusyState(false);
    };
    window.addEventListener("pageshow", onShow);
    return () => window.removeEventListener("pageshow", onShow);
  }, []);
  const start = () => {
    if (ref.current) return false;
    ref.current = true;
    setBusyState(true);
    return true;
  };
  const stop = () => {
    ref.current = false;
    setBusyState(false);
  };
  return { busy, start, stop };
}

/**
 * Sends a signed-in person to Google to connect it to this account. Every outcome ends on /connect-google:
 * success, an error from Google or Better Auth (?error=...), or, when this request itself fails before
 * reaching Google, ?error=link_start_failed. Returns false in that last case (the caller has navigated).
 */
export async function startGoogleLink(router: ReturnType<typeof useRouter>, loginHint?: string): Promise<boolean> {
  const res = await linkSocial({
    provider: "google",
    callbackURL: "/connect-google",
    errorCallbackURL: "/connect-google",
    ...(loginHint ? { loginHint } : {}),
  }).catch((e: unknown) => ({ error: { message: String(e) } }));
  if (res.error) {
    const code = isTooManyRequests(res.error) ? "too_many_requests" : "link_start_failed";
    toast.error("Could not start connecting Google", { description: res.error.message ?? "Please try again." });
    router.replace(`/connect-google?error=${code}`);
    router.refresh();
    return false;
  }
  return true; // The auth client is now redirecting the browser to Google.
}

/** True when Better Auth refused the request with 429 (its rate limit), so we can say so instead of blaming Google. */
function isTooManyRequests(error: object): boolean {
  return "status" in error && error.status === 429;
}

const googleButtonClass = "w-full";

/** "Continue with Google" for the sign-in and sign-up pages, with an "or" divider under it. */
export function GoogleSignInButton({ onError }: { onError?: (message: string) => void }) {
  const { busy, start, stop } = useBusy();

  async function onClick() {
    if (!start()) return;
    const res = await signIn
      .social({ provider: "google", callbackURL: "/create", errorCallbackURL: "/sign-in" })
      .catch((e: unknown) => ({ error: { message: String(e) } }));
    if (res.error) {
      stop();
      const msg = isTooManyRequests(res.error)
        ? TOO_MANY_REQUESTS_MESSAGE
        : "Could not reach Google sign-in. Try again, or use email and password.";
      onError?.(msg);
      toast.error("Google sign-in failed", { description: res.error.message ?? msg });
    }
  }

  return (
    <div className="space-y-5">
      <Button type="button" variant="secondary" size="lg" className={googleButtonClass} loading={busy} onClick={onClick} data-testid="auth-google">
        {!busy && <GoogleLogo />}
        Continue with Google
      </Button>
      <div className="flex items-center gap-3 text-xs uppercase tracking-wider text-subtle" aria-hidden="true">
        <span className="h-px flex-1 bg-line" />
        or
        <span className="h-px flex-1 bg-line" />
      </div>
    </div>
  );
}

/** "Connect Google" for /connect-google (signed-in people only). */
export function ConnectGoogleButton({ loginHint, label = "Connect Google" }: { loginHint?: string; label?: string }) {
  const router = useRouter();
  const { busy, start, stop } = useBusy();

  async function onClick() {
    if (!start()) return;
    if (!(await startGoogleLink(router, loginHint))) stop();
  }

  return (
    <Button type="button" variant="secondary" size="lg" className={googleButtonClass} loading={busy} onClick={onClick} data-testid="connect-google">
      {!busy && <GoogleLogo />}
      {label}
    </Button>
  );
}
