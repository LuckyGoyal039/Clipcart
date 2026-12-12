import { ArrowRight, CodeXml, Rocket } from "lucide-react";
import type { ReactNode } from "react";
import { Card } from "@/components/ds/card/card";
import { FlowDiagram } from "@/components/ds/flow-diagram/flow-diagram";
import { LinkButton } from "@/components/ds/link-button/link-button";
import { Stat } from "@/components/ds/stat/stat";
import { ARCHITECTURE, DECISIONS, FACE_PROOF, FEATURES, FOOTER_CTA, HEADLINE_NUMBERS, NUMBERS_NOTE } from "@/lib/how-it-works";
import { REPO_URL } from "@/lib/site";
import { FeatureTable } from "./feature-table";

/** One titled block of the page: a <section> named by its <h2> (a landmark region). */
function Block({ id, title, description, children }: { id: string; title: string; description?: ReactNode; children: ReactNode }) {
  return (
    <section id={id} aria-labelledby={`${id}-title`} data-testid={`how-${id}`} className="scroll-mt-20 space-y-5">
      <div className="space-y-1.5">
        <h2 id={`${id}-title`} className="text-h2">
          {title}
        </h2>
        {description && <p className="max-w-3xl text-body text-muted">{description}</p>}
      </div>
      {children}
    </section>
  );
}

/** The /how-it-works sections, top to bottom. All text comes from lib/how-it-works.ts. */
export function HowItWorksView() {
  return (
    <div className="space-y-section">
      <Block id="numbers" title="The numbers">
        <div className="grid gap-3 sm:grid-cols-3">
          {HEADLINE_NUMBERS.map((n) => (
            <Stat key={n.id} label={n.label} value={n.value} hint={n.hint} testId={`how-number-${n.id}`} />
          ))}
        </div>
        <p className="text-caption text-muted">{NUMBERS_NOTE}</p>
      </Block>

      <Block id="architecture" title={ARCHITECTURE.title} description={ARCHITECTURE.body}>
        <FlowDiagram label={ARCHITECTURE.label} steps={ARCHITECTURE.steps} returnNote={ARCHITECTURE.returnNote} idPrefix="arch" testId="how-diagram" />
      </Block>

      <Block id="features" title="What each feature uses">
        <FeatureTable rows={FEATURES} caption="What each feature uses" />
      </Block>

      <Block id="proof" title={FACE_PROOF.title}>
        <ol className="grid gap-3 md:grid-cols-2 lg:grid-cols-5">
          {FACE_PROOF.steps.map((s, i) => (
            <li key={s.id}>
              <Card className="h-full" padding="md">
                <span aria-hidden className="font-mono text-caption text-muted">
                  Step {i + 1}
                </span>
                <h3 className="mt-1.5 text-h3">{s.title}</h3>
                <p className="mt-1 text-body text-muted">{s.body}</p>
              </Card>
            </li>
          ))}
        </ol>
        <LinkButton href={FACE_PROOF.linkHref} variant="secondary" trailingIcon={ArrowRight} testId="how-results-link">
          {FACE_PROOF.linkLabel}
        </LinkButton>
      </Block>

      <Block id="decisions" title="Engineering decisions">
        <ul className="grid gap-3 md:grid-cols-2 lg:grid-cols-3">
          {DECISIONS.map((d) => (
            <li key={d.id}>
              <Card className="h-full" padding="md">
                <h3 className="text-h3">{d.title}</h3>
                <p className="mt-1 text-body text-muted">{d.body}</p>
              </Card>
            </li>
          ))}
        </ul>
      </Block>

      <section id="try" aria-labelledby="try-title" data-testid="how-try">
        <Card variant="raised" padding="lg" className="flex flex-col gap-5 md:flex-row md:items-center md:justify-between">
          <div className="space-y-1.5">
            <h2 id="try-title" className="text-h2">
              {FOOTER_CTA.title}
            </h2>
            <p className="text-body text-muted">{FOOTER_CTA.body}</p>
          </div>
          <div className="flex flex-wrap gap-3">
            <LinkButton href={FOOTER_CTA.tryIt.href} size="lg" leadingIcon={Rocket} testId="how-try-link">
              {FOOTER_CTA.tryIt.label}
            </LinkButton>
            <LinkButton href={REPO_URL} external variant="secondary" size="lg" leadingIcon={CodeXml} testId="how-repo-link">
              {FOOTER_CTA.repoLabel}
            </LinkButton>
          </div>
        </Card>
      </section>
    </div>
  );
}
