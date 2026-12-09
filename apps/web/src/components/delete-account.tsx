"use client";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { Trash2 } from "lucide-react";
import { Alert } from "@/components/ds/alert/alert";
import { Button } from "@/components/ds/button/button";
import { Field } from "@/components/ds/field/field";
import { Input } from "@/components/ds/input/input";
import { notify } from "@/components/ds/toast/toast";
import { GoogleLogo } from "@/components/google-button";
import { FRESH_SIGN_IN_MINUTES, REAUTH_RETURN_PATH, confirmationMatches, type DeleteCheck } from "@/lib/account-delete";
import { ApiProblem, api } from "@/lib/api";
import type { DeleteAccountResponse } from "@/lib/api-types";
import { signIn } from "@/lib/auth-client";
import { TOO_MANY_REQUESTS_MESSAGE } from "@/lib/oauth-errors";

export type DeleteAccountProps = {
  email: string;
  /** How this user proves it is them (src/lib/account-delete.ts). The server decides again on submit. */
  check?: DeleteCheck;
  /** Google sign-in is on (a user with no password can sign in again with it). */
  googleEnabled?: boolean;
  /** Open the dialog on load (back from "Sign in with Google again"). */
  openOnLoad?: boolean;
  /** Shown in the dialog on load, e.g. "Google sign-in was cancelled." */
  initialError?: string | null;
};

/**
 * "Delete my account" button + confirmation dialog. Everyone types their email; a password user also types the
 * password; a user with no password (Google sign-up) needs a sign-in from the last few minutes, and otherwise
 * gets a "Sign in with Google again" button first. The dialog is a native modal <dialog> (top layer, Esc, focus
 * trap and focus return come from the browser; the specs check `dialog[open]` and `:modal`) dressed in the
 * design system's dialog look and controls.
 */
export function DeleteAccount({ email, check: initialCheck = "password", googleEnabled = false, openOnLoad = false, initialError = null }: DeleteAccountProps) {
  const router = useRouter();
  const dialog = useRef<HTMLDialogElement>(null);
  const [check, setCheck] = useState<DeleteCheck>(initialCheck);
  const [typed, setTyped] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(initialError);
  const [busy, setBusy] = useState(false);
  const matches = confirmationMatches(typed, email);
  const needsPassword = check === "password";
  const canSubmit = check !== "sign-in-again" && matches && (!needsPassword || password !== "");

  useEffect(() => {
    if (!openOnLoad) return;
    dialog.current?.showModal();
    // A reload should not open the dialog again (or show the error again).
    const url = new URL(window.location.href);
    if (url.searchParams.has("deleting") || url.searchParams.has("error")) {
      url.searchParams.delete("deleting");
      url.searchParams.delete("error");
      window.history.replaceState(window.history.state, "", url);
    }
  }, [openOnLoad]);

  // Back from Google with the browser's Back button (bfcache): the page is live again, so is the dialog.
  useEffect(() => {
    const onShow = (e: PageTransitionEvent) => {
      if (e.persisted) setBusy(false);
    };
    window.addEventListener("pageshow", onShow);
    return () => window.removeEventListener("pageshow", onShow);
  }, []);

  function open() {
    setTyped("");
    setPassword("");
    setError(null);
    dialog.current?.showModal();
  }

  function close() {
    if (!busy) dialog.current?.close();
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!canSubmit) return;
    setBusy(true);
    setError(null);
    try {
      const res = await api<DeleteAccountResponse>("/api/v1/account", {
        method: "DELETE",
        json: needsPassword ? { confirmEmail: typed, password } : { confirmEmail: typed },
      });
      notify.success(res.message ?? "Your account and all its data are deleted.");
      dialog.current?.close();
      router.replace("/");
      router.refresh();
    } catch (err) {
      if (err instanceof ApiProblem && err.code === "REAUTH_REQUIRED") setCheck("sign-in-again");
      setError(err instanceof ApiProblem ? (err.problem.detail ?? err.problem.title) : "Something went wrong. Try again.");
      setBusy(false);
    }
  }

  async function signInAgain() {
    if (busy) return;
    setBusy(true);
    setError(null);
    const res = await signIn
      .social({ provider: "google", callbackURL: REAUTH_RETURN_PATH, errorCallbackURL: REAUTH_RETURN_PATH, loginHint: email })
      .catch((e: unknown) => ({ error: { message: String(e) } }));
    if (res.error) {
      setBusy(false);
      setError("status" in res.error && res.error.status === 429 ? TOO_MANY_REQUESTS_MESSAGE : "Could not reach Google sign-in. Try again.");
    }
    // Otherwise the auth client is taking the browser to Google; it comes back to the Account page.
  }

  return (
    <>
      <Button variant="danger" leadingIcon={Trash2} onClick={open} testId="account-delete-open">
        Delete my account
      </Button>
      <dialog
        ref={dialog}
        onCancel={(e) => {
          if (busy) e.preventDefault();
        }}
        className="m-auto w-[min(92vw,28rem)] rounded-2xl border border-line bg-surface-raised p-0 text-fg shadow-overlay backdrop:bg-overlay"
        aria-labelledby="delete-account-title"
      >
        <form onSubmit={submit} className="space-y-5 p-6">
          <div>
            <h2 id="delete-account-title" className="text-h3">
              Delete your account?
            </h2>
            <p className="mt-2 text-body text-muted">This deletes, for good:</p>
            <ul className="mt-2 list-disc space-y-1 pl-5 text-body text-muted">
              <li>your characters and their photos</li>
              <li>the face data computed from those photos</li>
              <li>every image you generated</li>
              <li>your history and your sign-in</li>
            </ul>
            <p className="mt-3 text-body font-medium text-bad">This cannot be undone.</p>
          </div>
          {check === "sign-in-again" ? (
            <Alert tone="warn" live="none" testId="account-delete-reauth-note">
              {googleEnabled
                ? `For your safety, sign in with Google again first. Then you have ${FRESH_SIGN_IN_MINUTES} minutes to delete your account.`
                : `For your safety, sign out and sign in again first. Then you have ${FRESH_SIGN_IN_MINUTES} minutes to delete your account.`}
            </Alert>
          ) : (
            <>
              <Field label="Type your email to confirm" id="delete-account-email">
                <Input
                  type="email"
                  autoComplete="off"
                  placeholder={email}
                  value={typed}
                  onChange={(e) => setTyped(e.target.value)}
                  testId="account-delete-email"
                />
              </Field>
              {needsPassword ? (
                <Field label="Password" id="delete-account-password">
                  <Input
                    type="password"
                    autoComplete="current-password"
                    maxLength={128}
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    testId="account-delete-password"
                  />
                </Field>
              ) : (
                <p className="text-body text-muted" data-testid="account-delete-fresh-note">
                  You signed in a few minutes ago, so no password is needed.
                </p>
              )}
            </>
          )}
          {error && (
            <Alert tone="bad" testId="account-delete-error">
              {error}
            </Alert>
          )}
          <div className="flex flex-wrap justify-end gap-2">
            <Button type="button" variant="ghost" onClick={close} disabled={busy} testId="account-delete-cancel">
              Cancel
            </Button>
            {check === "sign-in-again" ? (
              googleEnabled && (
                <Button type="button" variant="secondary" loading={busy} onClick={signInAgain} testId="account-delete-reauth">
                  {!busy && <GoogleLogo />}
                  Sign in with Google again
                </Button>
              )
            ) : (
              <Button type="submit" variant="danger" loading={busy} disabled={!canSubmit} testId="account-delete-submit">
                Delete everything
              </Button>
            )}
          </div>
        </form>
      </dialog>
    </>
  );
}
