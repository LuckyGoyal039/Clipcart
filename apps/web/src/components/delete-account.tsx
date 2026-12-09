"use client";
import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { Trash2 } from "lucide-react";
import { Alert } from "@/components/ds/alert/alert";
import { Button } from "@/components/ds/button/button";
import { Field } from "@/components/ds/field/field";
import { Input } from "@/components/ds/input/input";
import { notify } from "@/components/ds/toast/toast";
import { ApiProblem, api } from "@/lib/api";
import type { DeleteAccountResponse } from "@/lib/api-types";

/**
 * "Delete my account" button + confirmation dialog (type the email, enter the password). The dialog is a
 * native modal <dialog> (top layer, Esc, focus trap and focus return come from the browser; the specs check
 * `dialog[open]` and `:modal`) dressed in the design system's dialog look and controls.
 */
export function DeleteAccount({ email }: { email: string }) {
  const router = useRouter();
  const dialog = useRef<HTMLDialogElement>(null);
  const [typed, setTyped] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const matches = typed.trim().toLowerCase() === email.toLowerCase();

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
    if (!matches || !password) return;
    setBusy(true);
    setError(null);
    try {
      const res = await api<DeleteAccountResponse>("/api/v1/account", {
        method: "DELETE",
        json: { confirmEmail: typed, password },
      });
      notify.success(res.message ?? "Your account and all its data are deleted.");
      dialog.current?.close();
      router.replace("/");
      router.refresh();
    } catch (err) {
      setError(err instanceof ApiProblem ? (err.problem.detail ?? err.problem.title) : "Something went wrong. Try again.");
      setBusy(false);
    }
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
          {error && (
            <Alert tone="bad" testId="account-delete-error">
              {error}
            </Alert>
          )}
          <div className="flex justify-end gap-2">
            <Button type="button" variant="ghost" onClick={close} disabled={busy} testId="account-delete-cancel">
              Cancel
            </Button>
            <Button type="submit" variant="danger" loading={busy} disabled={!matches || !password} testId="account-delete-submit">
              Delete everything
            </Button>
          </div>
        </form>
      </dialog>
    </>
  );
}
