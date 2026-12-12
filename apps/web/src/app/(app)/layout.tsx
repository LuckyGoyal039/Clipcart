import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { AppShell } from "@/components/app-shell";
import { VideoFeatureProvider } from "@/components/video/video-feature";
import { getSession } from "@/server/auth";
import { env } from "@/server/env";

/** Signed-in pages: never in search results (robots.txt also disallows them). */
export const metadata: Metadata = { robots: { index: false, follow: false } };

export default async function AppLayout({ children }: { children: React.ReactNode }) {
  const session = await getSession();
  if (!session) redirect("/sign-in");
  const e = env();
  return (
    // Google sign-in is offered on /profile now, not in the shell.
    <AppShell
      user={{ name: session.user.name, email: session.user.email, image: session.user.image ?? null }}
      guest={Boolean(session.user.isAnonymous)}
    >
      {/* Only these booleans reach the browser: Animate / Make it talk are hidden and the forms explain it when off. */}
      <VideoFeatureProvider enabled={e.GENERATION_ENABLED && e.VIDEO_ENABLED} talking={e.TALKING_ENABLED}>
        {children}
      </VideoFeatureProvider>
    </AppShell>
  );
}
