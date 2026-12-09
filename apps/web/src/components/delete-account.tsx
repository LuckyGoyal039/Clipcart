"use client";
import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Field, Input } from "@/components/ui/field";
import { ApiProblem, api } from "@/lib/api";
import type { DeleteAccountResponse } from "@/lib/api-types";

/** "Delete account" button + confirmation dialog (type the email, enter the password). */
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
      toast.success(res.message ?? "Your account and all its data are deleted.");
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
      <Button variant="danger" onClick={open} data-testid="account-delete-open">
        Delete my account
      </Button>
      <dialog
        ref={dialog}
        onCancel={(e) => {
          if (busy) e.preventDefault();
        }}
        className="m-auto w-[min(92vw,28rem)] rounded-2xl border border-line bg-bg-elev p-0 text-fg backdrop:bg-black/60"
        aria-labelledby="delete-account-title"
      >
        <form onSubmit={submit} className="space-y-5 p-6">
          <div>
            <h2 id="delete-account-title" className="text-lg font-semibold">
              Delete your account?
            </h2>
            <p className="mt-2 text-sm text-muted">This deletes, for good:</p>
            <ul className="mt-2 list-disc space-y-1 pl-5 text-sm text-muted">
              <li>your characters and their photos</li>
              <li>the face data computed from those photos</li>
              <li>every image you generated</li>
              <li>your history and your sign-in</li>
            </ul>
            <p className="mt-3 text-sm font-medium text-bad">This cannot be undone.</p>
          </div>
          <Field label="Type your email to confirm" htmlFor="delete-account-email">
            <Input
              id="delete-account-email"
              type="email"
              autoComplete="off"
              placeholder={email}
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
              data-testid="account-delete-email"
            />
          </Field>
          <Field label="Password" htmlFor="delete-account-password">
            <Input
              id="delete-account-password"
              type="password"
              autoComplete="current-password"
              maxLength={128}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              data-testid="account-delete-password"
            />
          </Field>
          {error && (
            <p role="alert" className="rounded-xl border border-bad/30 bg-bad/10 px-3 py-2 text-sm text-bad" data-testid="account-delete-error">
              {error}
            </p>
          )}
          <div className="flex justify-end gap-2">
            <Button type="button" variant="ghost" onClick={close} disabled={busy} data-testid="account-delete-cancel">
              Cancel
            </Button>
            <Button type="submit" variant="danger" loading={busy} disabled={!matches || !password} data-testid="account-delete-submit">
              Delete everything
            </Button>
          </div>
        </form>
      </dialog>
    </>
  );
}
