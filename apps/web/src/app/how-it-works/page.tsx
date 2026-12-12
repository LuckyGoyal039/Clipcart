import type { Metadata } from "next";
import { Footer } from "@/components/ds/footer/footer";
import { PageHeader } from "@/components/ds/page-header/page-header";
import { HowItWorksView } from "@/components/how-it-works/how-it-works-view";
import { PublicHeader } from "@/components/leaderboard/public-header";
import { Logo } from "@/components/logo";
import { HOW_IT_WORKS_LABEL, HOW_IT_WORKS_PATH, PITCH } from "@/lib/how-it-works";
import { REPO_URL, pageMetadata } from "@/lib/site";

export const metadata: Metadata = pageMetadata({
  title: HOW_IT_WORKS_LABEL,
  description: "How ClipCart keeps one face across AI images and videos: the architecture, the models, the face-lock test and the engineering decisions, in one page.",
  path: HOW_IT_WORKS_PATH,
});

/** Public (no login): a one-page tour for someone with a minute to spare. */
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
          className="mb-12"
        />
        <HowItWorksView />
      </main>
      <Footer
        brand={<Logo />}
        links={[
          { label: "Home", href: "/" },
          { label: "Face-lock test results", href: "/leaderboard" },
          { label: "Code on GitHub", href: REPO_URL, external: true },
          { label: "Sign up", href: "/sign-up" },
        ]}
        note="Synthetic or consented subjects only."
      />
    </div>
  );
}
