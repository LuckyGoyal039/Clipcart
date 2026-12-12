import type { Metadata } from "next";
import { Footer } from "@/components/ds/footer/footer";
import { PageHeader } from "@/components/ds/page-header/page-header";
import { ContactLinks, HowItWorksView } from "@/components/how-it-works/how-it-works-view";
import { PublicHeader } from "@/components/leaderboard/public-header";
import { Logo } from "@/components/logo";
import { HOW_IT_WORKS_LABEL, HOW_IT_WORKS_PATH, PITCH } from "@/lib/how-it-works";
import { AUTHOR, REPO_URL, pageMetadata } from "@/lib/site";

export const metadata: Metadata = pageMetadata({
  title: HOW_IT_WORKS_LABEL,
  description: "The system design of ClipCart, by Lucky Goyal: architecture, Postgres job queue, scale-to-zero GPU workers on Modal, cost guards, face-lock evaluation, CI and the release pipeline.",
  path: HOW_IT_WORKS_PATH,
});

/** Public (no login): the system design, for engineers and hiring managers. */
export default function HowItWorksPage() {
  return (
    <div className="flex min-h-dvh flex-col bg-bg text-fg">
      <PublicHeader pathname={HOW_IT_WORKS_PATH} />
      <main id="main" className="mx-auto w-full max-w-6xl flex-1 px-page-x pb-section pt-8 md:pt-12">
        <PageHeader
          eyebrow={PITCH.eyebrow}
          title={PITCH.title}
          subtitle={PITCH.body}
          breadcrumbs={[{ label: "Home", href: "/" }, { label: HOW_IT_WORKS_LABEL }]}
          className="mb-6"
        />
        <div className="mb-12 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between" data-testid="how-author">
          <p className="text-body text-muted">
            Built by <span className="font-medium text-fg">{AUTHOR.name}</span>
          </p>
          <ContactLinks where="top" />
        </div>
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
