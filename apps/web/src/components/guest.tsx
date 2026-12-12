"use client";
import { UserPlus } from "lucide-react";
import { createContext, useContext, type ReactNode } from "react";
import { Alert } from "@/components/ds/alert/alert";
import { LinkButton } from "@/components/ds/link-button/link-button";
import { GUEST_COPY, SIGN_UP_HREF } from "@/lib/ui-config/guest";

/**
 * Whether the signed-in person is a guest ("Try it free", server/guests.ts). The (app) layout reads the session on
 * the server and passes only this boolean down. Outside the provider: not a guest.
 */
const Guest = createContext(false);

export function GuestProvider({ guest, children }: { guest: boolean; children: ReactNode }) {
  return <Guest.Provider value={guest}>{children}</Guest.Provider>;
}

export const useGuest = () => useContext(Guest);

/** The slim bar at the top of every signed-in page while a guest. */
export function GuestBanner() {
  return (
    <div
      role="status"
      data-testid="guest-banner"
      className="mb-6 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-line bg-accent-subtle px-4 py-2.5 text-body text-accent-subtle-fg"
    >
      <p className="min-w-0">{GUEST_COPY.banner}</p>
      <LinkButton href={SIGN_UP_HREF} size="sm" leadingIcon={UserPlus} testId="guest-banner-sign-up">
        {GUEST_COPY.signUp}
      </LinkButton>
    </div>
  );
}

/** Shown instead of a form only accounts can use (videos, talking): "Sign up to …" with the Sign up link. */
export function SignUpNotice({ what }: { what: string }) {
  return (
    <Alert
      tone="info"
      title={GUEST_COPY.noticeTitle(what)}
      testId="sign-up-notice"
      actions={
        <LinkButton href={SIGN_UP_HREF} size="sm" leadingIcon={UserPlus} testId="sign-up-notice-link">
          {GUEST_COPY.signUp}
        </LinkButton>
      }
    >
      {GUEST_COPY.noticeBody}
    </Alert>
  );
}
