"use client";
import { Copy, ExternalLink, Link2, Share2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Button, buttonVariants } from "@/components/ds/button/button";
import { Dialog } from "@/components/ds/dialog/dialog";
import { Field } from "@/components/ds/field/field";
import { Input } from "@/components/ds/input/input";
import { notify } from "@/components/ds/toast/toast";
import { api, toastError } from "@/lib/api";

export type ShareButtonProps = {
  kind: "generation" | "video";
  id: string;
  /** The current public link (the API's `shareUrl`), or null when not shared. */
  shareUrl?: string | null;
  /** Called with the new link, or null after "Stop sharing". */
  onChange?: (shareUrl: string | null) => void;
  className?: string;
};

/**
 * "Share": a dialog that makes a public link to one finished image or video (anyone with it can look, no login),
 * shows it with Copy, and can stop sharing (the link 404s at once).
 */
export function ShareButton({ kind, id, shareUrl, onChange, className }: ShareButtonProps) {
  const [url, setUrl] = useState<string | null>(shareUrl ?? null);
  const [busy, setBusy] = useState<"create" | "stop" | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const createButton = useRef<HTMLButtonElement>(null);
  /** Set by create / stop: the control that had focus is gone after the change, so focus moves to its successor. */
  const moveFocus = useRef(false);
  const path = `/api/v1/${kind === "video" ? "videos" : "generations"}/${id}/share`;
  const what = kind === "video" ? "video" : "image";

  const set = (next: string | null) => {
    setUrl(next);
    onChange?.(next);
  };

  async function create() {
    setBusy("create");
    try {
      const next = (await api<{ shareUrl: string }>(path, { method: "POST" })).shareUrl;
      moveFocus.current = true;
      set(next);
    } catch (e) {
      toastError(e);
    } finally {
      setBusy(null);
    }
  }

  // Create -> the link (selected, ready to copy); Stop sharing -> Create again.
  useEffect(() => {
    if (!moveFocus.current) return;
    moveFocus.current = false;
    (url ? input.current : createButton.current)?.focus();
  }, [url]);

  async function stop() {
    setBusy("stop");
    try {
      await api(path, { method: "DELETE" });
      moveFocus.current = true;
      set(null);
      notify.success("Sharing stopped", { description: "The link no longer works." });
    } catch (e) {
      toastError(e);
    } finally {
      setBusy(null);
    }
  }

  async function copy() {
    if (!url) return;
    try {
      await navigator.clipboard.writeText(url);
      notify.success("Link copied");
    } catch {
      input.current?.select();
      notify.error("Could not copy", { description: "The link is selected: copy it with Ctrl+C (Cmd+C on a Mac)." });
    }
  }

  return (
    <Dialog
      title={`Share this ${what}`}
      description={`Anyone with the link can see this ${what}, its prompt and its date without signing in. Never your name or email.`}
      testId="share-dialog"
      trigger={
        <Button variant="secondary" size="sm" leadingIcon={Share2} className={className} testId="share-open" data-shared={url ? "true" : "false"}>
          {url ? "Shared" : "Share"}
        </Button>
      }
      footer={
        url ? (
          <Button variant="danger" size="sm" loading={busy === "stop"} onClick={stop} testId="share-stop">
            Stop sharing
          </Button>
        ) : undefined
      }
    >
      {url ? (
        <div className="space-y-3">
          <Field label="Public link">
            <Input ref={input} readOnly value={url} onFocus={(e) => e.currentTarget.select()} testId="share-url" />
          </Field>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" leadingIcon={Copy} onClick={copy} testId="share-copy">
              Copy link
            </Button>
            <a href={url} target="_blank" rel="noreferrer" className={buttonVariants({ variant: "ghost", size: "sm" })} data-testid="share-visit">
              <ExternalLink aria-hidden /> Open
            </a>
          </div>
        </div>
      ) : (
        <div className="space-y-3">
          <p className="text-body text-muted">Nobody else can see it yet. Make a link to send it to anyone, for example a recruiter.</p>
          <Button ref={createButton} leadingIcon={Link2} loading={busy === "create"} onClick={create} testId="share-create">
            Create public link
          </Button>
        </div>
      )}
    </Dialog>
  );
}
