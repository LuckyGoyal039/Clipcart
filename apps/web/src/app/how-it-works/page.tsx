import { ArrowDown, Sparkles } from "lucide-react";
import type { Metadata } from "next";
import { Footer } from "@/components/ds/footer/footer";
import { LinkButton } from "@/components/ds/link-button/link-button";
import { Stat } from "@/components/ds/stat/stat";
import { ContactLinks, Eyebrow, HowItWorksView } from "@/components/how-it-works/how-it-works-view";
import { PublicHeader } from "@/components/leaderboard/public-header";
import { Logo } from "@/components/logo";
import { HEADLINE_NUMBERS, HOW_IT_WORKS_LABEL, HOW_IT_WORKS_PATH, PITCH, SECTION_LINKS } from "@/lib/how-it-works";
import { AUTHOR, REPO_URL, pageMetadata } from "@/lib/site";

export const metadata: Metadata = pageMetadata({
  title: HOW_IT_WORKS_LABEL,
  description: "The system design of ClipCart, by Lucky Goyal: tech stack, architecture, Postgres job queue, scale-to-zero GPU workers on Modal, cost guards and measured time and cost per job.",
  path: HOW_IT_WORKS_PATH,
});

/** Public (no login): the system design, for engineers and hiring managers. */
export default function HowItWorksPage() {
  return (
    <div className="flex min-h-dvh flex-col bg-bg text-fg">
      <PublicHeader pathname={HOW_IT_WORKS_PATH} />
      <main id="main" className="mx-auto w-full max-w-6xl flex-1 px-page-x pb-section pt-10 md:pt-16">
        <header className="mb-section space-y-6">
          <div className="max-w-3xl space-y-3">
            <Eyebrow>{PITCH.eyebrow}</Eyebrow>
            <h1 className="text-h1 md:text-display">{PITCH.title}</h1>
            <p className="text-body text-muted">{PITCH.body}</p>
          </div>
          <div className="flex flex-wrap gap-2.5">
            <LinkButton href="/" size="lg" leadingIcon={Sparkles} testId="how-try-link">
              Try it free
            </LinkButton>
            <LinkButton href="#architecture" variant="secondary" size="lg" trailingIcon={ArrowDown}>
              See the architecture
            </LinkButton>
          </div>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            {HEADLINE_NUMBERS.map((n) => (
              <Stat key={n.id} label={n.label} value={n.value} hint={n.hint} testId={`how-number-${n.id}`} />
            ))}
          </div>
          <div className="flex flex-col gap-3 border-t border-line pt-5 md:flex-row md:items-center md:justify-between" data-testid="how-author">
            <p className="text-body text-muted">
              Built by <span className="font-medium text-fg">{AUTHOR.name}</span>
            </p>
            <ContactLinks where="top" />
          </div>
          <nav aria-label="On this page" className="flex flex-wrap gap-x-4 gap-y-2 text-body">
            {SECTION_LINKS.map((s) => (
              <a key={s.id} href={`#${s.id}`} className="rounded text-muted underline-offset-4 hover:text-fg hover:underline focus-ring">
                {s.label}
              </a>
            ))}
          </nav>
        </header>
        <HowItWorksView />
      </main>
      <Footer
        brand={<Logo />}
        links={[
          { label: "Home", href: "/" },
          { label: "Face-lock test results", href: "/leaderboard" },
          { label: "Code on GitHub", href: REPO_URL, external: true },
          { label: "Email", href: `mailto:${AUTHOR.email}` },
        ]}
        note="Synthetic or consented subjects only."
      />
    </div>
  );
}
