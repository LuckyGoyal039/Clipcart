import { ArrowRight, Fingerprint, Gauge, ScanFace, ShieldCheck, Trophy } from "lucide-react";
import { Badge } from "@/components/ds/badge/badge";
import { Card } from "@/components/ds/card/card";
import { Footer } from "@/components/ds/footer/footer";
import { ImageFrame } from "@/components/ds/image-frame/image-frame";
import { LinkButton } from "@/components/ds/link-button/link-button";
import { Progress } from "@/components/ds/progress/progress";
import { ScoreBadge, ScoreMeter } from "@/components/ds/score/score";
import { Stepper } from "@/components/ds/stepper/stepper";
import { ThemeToggle } from "@/components/ds/theme-toggle/theme-toggle";
import { Logo } from "@/components/logo";
import { SCORE_BANDS } from "@/components/score";
import { SITE_DESCRIPTION, pageMetadata } from "@/lib/site";
import { PUBLIC_NAV } from "@/lib/ui-config/nav";
import { getSession } from "@/server/auth";

const STEPS = [
  {
    icon: ScanFace,
    title: "Add a character",
    body: "One person: a name, a consent record and a few reference photos. Every photo is checked for one clear face.",
  },
  {
    icon: Fingerprint,
    title: "Describe a scene",
    body: "InstantID steers SDXL with the face from the best reference photo, at the strength you choose. Up to 4 images at once.",
  },
  {
    icon: Gauge,
    title: "See how close it is",
    body: "ArcFace compares each result with the reference and turns it into a plain-English face-match score.",
  },
];

/** The hero picture: a studio card built from real components and two synthetic sample faces. */
function StudioPreview() {
  return (
    <Card variant="raised" padding="none" className="overflow-hidden" aria-label="Example: four images of one character, each with its face-match score" role="img">
      <div className="flex items-center gap-2 border-b border-line px-5 py-3.5">
        <span aria-hidden className="h-2 w-2 rounded-pill bg-accent" />
        <p className="truncate text-sm text-fg">walking down a rainy Tokyo street at night, neon reflections</p>
      </div>
      <div className="flex flex-wrap gap-1.5 px-5 pt-4">
        <Badge tone="accent" size="md">InstantID</Badge>
        <Badge size="md">4 images</Badge>
        <Badge size="md">Portrait</Badge>
      </div>
      <div className="grid grid-cols-2 gap-3 p-5">
        <ImageFrame src="/samples/face-a.webp" alt="" aspect="portrait" topLeft={<ScoreBadge overlay value={0.62} label="Strong match" tone="strong" size="sm" />} />
        <ImageFrame
          src="/samples/face-a.webp"
          alt=""
          aspect="portrait"
          slotProps={{ img: { className: "scale-125 object-top" } }}
          topLeft={<ScoreBadge overlay value={0.48} label="Likely same person" tone="likely" size="sm" />}
        />
        <ImageFrame src="/samples/face-b.webp" alt="" aspect="portrait" topLeft={<ScoreBadge overlay value={0.04} label="Looks different" tone="different" size="sm" />} />
        <ImageFrame alt="" aspect="portrait" state="loading" />
      </div>
      <div className="space-y-3 border-t border-line bg-surface-sunken px-5 py-4">
        <Progress value={64} label="Generating image 4 of 4" caption="Generating · image 4 of 4 · 64%" />
        <Stepper
          label="Stages"
          current={2}
          steps={[
            { id: "l", label: "Loading" },
            { id: "g", label: "Generating" },
            { id: "s", label: "Scoring" },
          ]}
          className="text-caption"
        />
      </div>
    </Card>
  );
}

export const metadata = pageMetadata({ description: SITE_DESCRIPTION, path: "/" });

export default async function Landing() {
  const session = await getSession();
  return (
    <div className="relative min-h-dvh overflow-hidden bg-bg">
      <div aria-hidden className="pointer-events-none absolute -top-40 left-1/2 h-96 w-full max-w-3xl -translate-x-1/2 rounded-pill bg-accent/6 blur-3xl" />
      <header className="relative px-page-x">
        <div className="mx-auto flex max-w-6xl items-center justify-between py-5">
        <Logo />
        <nav aria-label="Account" className="flex items-center gap-2">
          {PUBLIC_NAV.primary.map((n) => (
            <LinkButton key={n.id} href={n.href} variant="ghost" size="sm" leadingIcon={n.icon} testId={n.testId} className="hidden sm:inline-flex">
              {n.label}
            </LinkButton>
          ))}
          <ThemeToggle />
          {session ? (
            <LinkButton href="/create" size="sm" trailingIcon={ArrowRight}>
              Open studio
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
        </div>
      </header>

      <main className="relative">
        <section className="px-page-x">
          <div className="mx-auto grid max-w-6xl grid-cols-1 items-center gap-12 pb-section pt-10 md:pt-16 lg:grid-cols-[minmax(0,1fr)_minmax(0,28rem)]">
          <div className="min-w-0 animate-fade-up">
            <Badge size="md" dot className="mb-6 bg-surface">
              Consistent-face AI images and videos
            </Badge>
            <h1 className="text-h1 md:text-display">
              Same face. <span className="bg-gradient-to-r from-accent to-accent-2 bg-clip-text text-transparent">Any scene.</span>
              <br />
              Measured, not guessed.
            </h1>
            <p className="mt-6 max-w-xl text-base leading-relaxed text-muted md:text-lg">
              ClipCart makes AI images and short videos that keep one person&rsquo;s face the same in every scene. Add a few photos
              (with their consent), describe a scene, and each image comes back with a face-match score that shows how close it is.
            </p>
            <div className="mt-8 flex flex-wrap gap-3">
              <LinkButton href={session ? "/create" : "/sign-up"} size="lg" trailingIcon={ArrowRight}>
                {session ? "Open studio" : "Create your first character"}
              </LinkButton>
              {!session && (
                <LinkButton href="/sign-in" variant="secondary" size="lg">
                  I have an account
                </LinkButton>
              )}
            </div>
            <LinkButton
              href="/leaderboard"
              variant="ghost"
              size="sm"
              leadingIcon={Trophy}
              trailingIcon={ArrowRight}
              className="-ml-3 mt-5"
              testId="landing-leaderboard-link"
            >
              See how the face-lock methods compare
            </LinkButton>
            <p className="mt-4 flex items-center gap-2 text-caption text-muted">
              <ShieldCheck aria-hidden className="h-4 w-4 text-ok" />
              Consent first: only photos of yourself or of people who agreed.
            </p>
            <p className="mt-2 text-caption text-muted">Built on SDXL + InstantID, scored with ArcFace.</p>
          </div>
          <div className="min-w-0 animate-fade-up">
            <StudioPreview />
          </div>
          </div>
        </section>

        <section id="how" aria-labelledby="how-title" className="border-t border-line bg-bg-elev px-page-x">
          <div className="mx-auto max-w-6xl py-section">
            <p className="text-label uppercase text-accent">How it works</p>
            <h2 id="how-title" className="mt-2 text-h2">
              From a few photos to a measured image
            </h2>
            <ol className="mt-8 grid gap-4 md:grid-cols-3">
              {STEPS.map((s, i) => (
                <li key={s.title}>
                  <Card className="h-full">
                    <div className="flex items-center gap-3">
                      <span className="grid h-10 w-10 place-items-center rounded-control bg-accent-subtle text-accent-subtle-fg">
                        <s.icon aria-hidden className="h-5 w-5" />
                      </span>
                      <span className="font-mono text-caption text-muted">Step {i + 1}</span>
                    </div>
                    <h3 className="mt-4 text-h3">{s.title}</h3>
                    <p className="mt-1.5 text-body text-muted">{s.body}</p>
                  </Card>
                </li>
              ))}
            </ol>

            <Card className="mt-6 grid gap-6 md:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)] md:items-center" padding="lg">
              <div>
                <h3 className="text-h3">What the score means</h3>
                <p className="mt-1.5 text-body text-muted">
                  ArcFace turns a face into 512 numbers and compares them with the reference photo. 1.0 is identical; around 0.4 and
                  above usually reads as the same person.
                </p>
              </div>
              <ul className="space-y-3">
                {SCORE_BANDS.map((b) => (
                  <li key={b.label} className="grid grid-cols-[minmax(0,9rem)_minmax(0,1fr)] items-center gap-3">
                    <span className="text-sm text-fg">{b.label}</span>
                    <ScoreMeter value={b.example} label={b.label} tone={b.tone} ticks={[0.25, 0.4, 0.55]} />
                  </li>
                ))}
              </ul>
            </Card>
          </div>
        </section>
      </main>

      <Footer
        brand={<Logo className="text-body" />}
        testId="landing-footer"
        note="ClipCart is an engineering project. Only upload photos of yourself or of people who agreed."
        className="relative"
      />
    </div>
  );
}
