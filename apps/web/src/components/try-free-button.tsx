"use client";
import { Sparkles } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { Button } from "@/components/ds/button/button";
import { notify } from "@/components/ds/toast/toast";
import { authClient } from "@/lib/auth-client";
import { GUEST_COPY, GUEST_START_HREF } from "@/lib/ui-config/guest";

/** "Try it free": a guest session (no account), then Create with One photo picked. server/guests.ts has the rules. */
export function TryFreeButton() {
  const router = useRouter();
  const [loading, setLoading] = useState(false);

  async function start() {
    setLoading(true);
    const res = await authClient.signIn.anonymous();
    if (res.error) {
      setLoading(false);
      notify.error(GUEST_COPY.tryFreeFailed, { description: res.error.message ?? "Try again in a moment." });
      return;
    }
    router.replace(GUEST_START_HREF);
    router.refresh();
  }

  return (
    <Button variant="secondary" size="lg" leadingIcon={Sparkles} loading={loading} onClick={() => void start()} testId="landing-try-free">
      {GUEST_COPY.tryFree}
    </Button>
  );
}
