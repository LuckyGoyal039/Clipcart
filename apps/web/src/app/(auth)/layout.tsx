import { ShieldCheck } from "lucide-react";
import Link from "next/link";
import { redirect } from "next/navigation";
import { Card } from "@/components/ds/card/card";
import { ImageFrame } from "@/components/ds/image-frame/image-frame";
import { ScoreBadge } from "@/components/ds/score/score";
import { ThemeToggle } from "@/components/ds/theme-toggle/theme-toggle";
import { Logo } from "@/components/logo";
import { HOME_HREF } from "@/lib/ui-config/nav";
import { getSession } from "@/server/auth";

/** Sign-in / sign-up frame: the form on the right, a quiet product panel on the left from lg. */
export default async function AuthLayout({ children }: { children: React.ReactNode }) {
  // A guest ("Try it free") may sign up or in: that keeps their image (server/guests.ts).
  const session = await getSession();
  if (session && !session.user.isAnonymous) redirect(HOME_HREF);
  return (
    <div className="grid min-h-dvh bg-bg lg:grid-cols-2">
      <aside className="relative hidden overflow-hidden border-r border-line bg-bg-elev lg:flex lg:flex-col lg:justify-between lg:p-12">
        <div aria-hidden className="pointer-events-none absolute -left-24 -top-24 h-96 w-96 rounded-pill bg-accent/6 blur-3xl" />
        <Link href="/" className="relative self-start rounded-lg focus-ring">
          <Logo />
        </Link>
        <div className="relative mx-auto w-full max-w-md">
          <div className="grid grid-cols-2 gap-3" aria-hidden>
            <ImageFrame src="/samples/face-a.webp" alt="" aspect="portrait" loading="lazy" className="translate-y-6 shadow-raised" topLeft={<ScoreBadge overlay value={0.62} label="Strong match" tone="strong" size="sm" />} />
            <ImageFrame src="/samples/face-b.webp" alt="" aspect="portrait" loading="lazy" className="shadow-raised" topLeft={<ScoreBadge overlay value={0.57} label="Strong match" tone="strong" size="sm" />} />
          </div>
          <h2 className="mt-14 text-h2">Same face. Any scene.</h2>
          <p className="mt-2 text-body text-muted">AI images and videos that keep one person&rsquo;s face, with a face-match score on every image.</p>
        </div>
        <p className="relative flex items-center gap-2 text-caption text-muted">
          <ShieldCheck aria-hidden className="h-4 w-4 text-ok" />
          Only upload photos of yourself or of people who agreed.
        </p>
      </aside>

      <div className="relative flex flex-col px-page-x py-6">
        <div className="flex items-center justify-between lg:justify-end">
          <Link href="/" className="rounded-lg focus-ring lg:hidden">
            <Logo />
          </Link>
          <ThemeToggle />
        </div>
        <main className="flex flex-1 items-center justify-center py-10">
          <Card variant="raised" padding="lg" className="w-full max-w-sm animate-fade-up md:p-8">
            {children}
          </Card>
        </main>
      </div>
    </div>
  );
}
