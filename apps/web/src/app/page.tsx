import { ArrowRight, Fingerprint, Gauge, ScanFace, Trophy } from "lucide-react";
import { LinkButton as DsLinkButton } from "@/components/ds/link-button/link-button";
import { LinkButton } from "@/components/ui/button";
import { Logo } from "@/components/logo";
import { ThemeToggle } from "@/components/theme-toggle";
import { PUBLIC_NAV } from "@/lib/ui-config/nav";
import { getSession } from "@/server/auth";

export default async function Landing() {
  const session = await getSession();
  return (
    <div className="grain relative min-h-screen overflow-hidden">
      <header className="mx-auto flex max-w-6xl items-center justify-between px-6 py-6">
        <Logo />
        <nav className="flex items-center gap-2">
          {PUBLIC_NAV.primary.map((n) => (
            <DsLinkButton key={n.id} href={n.href} variant="ghost" size="sm" leadingIcon={n.icon} testId={n.testId} className="hidden sm:inline-flex">
              {n.label}
            </DsLinkButton>
          ))}
          <ThemeToggle />
          {session ? (
            <LinkButton href="/create" size="sm">
              Open studio <ArrowRight className="h-3.5 w-3.5" />
            </LinkButton>
          ) : (
            <>
              <LinkButton href="/sign-in" variant="ghost" size="sm">
                Sign in
              </LinkButton>
              <LinkButton href="/sign-up" size="sm">
                Get started
              </LinkButton>
            </>
          )}
        </nav>
      </header>

      <main className="mx-auto max-w-6xl px-6 pb-24 pt-14 md:pt-24">
        <div className="max-w-3xl animate-fade-up">
          <p className="mb-5 inline-flex items-center gap-2 rounded-full border border-line bg-surface/60 px-3 py-1 text-xs text-muted backdrop-blur">
            <span className="h-1.5 w-1.5 rounded-full bg-ok" /> SDXL + InstantID, scored with ArcFace
          </p>
          <h1 className="text-4xl font-semibold leading-[1.05] tracking-tight md:text-6xl">
            Same face. <span className="bg-gradient-to-r from-accent to-accent-2 bg-clip-text text-transparent">Any scene.</span>
            <br />
            Measured, not guessed.
          </h1>
          <p className="mt-6 max-w-xl text-base leading-relaxed text-muted md:text-lg">
            Upload a few photos of someone (with their consent), describe a scene, and ClipCart generates an image that
            keeps their face. Every image gets a face-match score, so you can see how close it really is.
          </p>
          <div className="mt-9 flex flex-wrap gap-3">
            <LinkButton href={session ? "/create" : "/sign-up"} size="lg">
              {session ? "Open studio" : "Create your first character"} <ArrowRight className="h-4 w-4" />
            </LinkButton>
            {!session && (
              <LinkButton href="/sign-in" variant="secondary" size="lg">
                I have an account
              </LinkButton>
            )}
          </div>
          <DsLinkButton href="/leaderboard" variant="ghost" size="sm" leadingIcon={Trophy} trailingIcon={ArrowRight} className="mt-5 -ml-3" testId="landing-leaderboard-link">
            See how the face-lock methods compare
          </DsLinkButton>
        </div>

        <div className="mt-20 grid gap-4 md:grid-cols-3">
          {[
            { icon: ScanFace, title: "Characters", body: "A character is one person: a name, a consent record and their reference photos." },
            { icon: Fingerprint, title: "Identity-locked generation", body: "InstantID steers SDXL with the face from the reference photo, at the strength you choose." },
            { icon: Gauge, title: "Face-match score", body: "ArcFace compares the result with the reference. Higher means more like the same person." },
          ].map((f, i) => (
            <div
              key={f.title}
              className="animate-fade-up rounded-2xl border border-line bg-surface/60 p-6 backdrop-blur"
              style={{ animationDelay: `${120 + i * 80}ms` }}
            >
              <f.icon className="h-5 w-5 text-accent" />
              <h3 className="mt-4 font-semibold">{f.title}</h3>
              <p className="mt-1.5 text-sm leading-relaxed text-muted">{f.body}</p>
            </div>
          ))}
        </div>
      </main>
      <footer className="mx-auto max-w-6xl px-6 pb-10 text-xs text-subtle">
        ClipCart is an engineering project. Only upload photos of yourself or of people who agreed.
      </footer>
    </div>
  );
}
