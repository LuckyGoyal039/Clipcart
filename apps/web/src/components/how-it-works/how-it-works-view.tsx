import { ArrowRight, BriefcaseBusiness, CodeXml, Mail } from "lucide-react";
import type { ReactNode } from "react";
import { Badge } from "@/components/ds/badge/badge";
import { Card } from "@/components/ds/card/card";
import { FlowDiagram } from "@/components/ds/flow-diagram/flow-diagram";
import { LinkButton } from "@/components/ds/link-button/link-button";
import { Stat } from "@/components/ds/stat/stat";
import {
  ARCHITECTURE,
  CONTACT,
  DECISIONS,
  FACE_PROOF,
  FEATURES,
  HEADLINE_NUMBERS,
  NUMBERS_NOTE,
  RELIABILITY,
  SHIPPING,
  STACK,
  type Decision,
} from "@/lib/how-it-works";
import { AUTHOR, REPO_URL } from "@/lib/site";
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

/** GitHub, email and (when set) LinkedIn. `where` keeps the test ids apart (header strip vs closing card). */
export function ContactLinks({ where, size = "md" }: { where: "top" | "end"; size?: "md" | "lg" }) {
  return (
    <div className="flex flex-wrap gap-2.5">
      <LinkButton href={REPO_URL} external size={size} leadingIcon={CodeXml} testId={where === "end" ? "how-repo-link" : "how-repo-link-top"}>
        {CONTACT.repoLabel}
      </LinkButton>
      <LinkButton href={`mailto:${AUTHOR.email}`} variant="secondary" size={size} leadingIcon={Mail} testId={`how-email-${where}`}>
        {CONTACT.emailLabel}
      </LinkButton>
      {AUTHOR.linkedinUrl && (
        <LinkButton href={AUTHOR.linkedinUrl} external variant="secondary" size={size} leadingIcon={BriefcaseBusiness} testId={`how-linkedin-${where}`}>
          {CONTACT.linkedinLabel}
        </LinkButton>
      )}
    </div>
  );
}

function CardGrid({ items }: { items: Decision[] }) {
  return (
    <ul className="grid gap-3 md:grid-cols-2 lg:grid-cols-3">
      {items.map((d) => (
        <li key={d.id}>
          <Card className="h-full" padding="md">
            <h3 className="text-h3">{d.title}</h3>
            <p className="mt-1 text-body text-muted">{d.body}</p>
          </Card>
        </li>
      ))}
    </ul>
  );
}

/** The /how-it-works (system design) sections, top to bottom. All text comes from lib/how-it-works.ts. */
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

      <Block id="decisions" title="Engineering decisions">
        <CardGrid items={DECISIONS} />
      </Block>

      <Block id="reliability" title="Keeping jobs correct and cheap">
        <CardGrid items={RELIABILITY} />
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

      <Block id="shipping" title="How a change ships">
        <CardGrid items={SHIPPING} />
      </Block>

      <Block id="stack" title="Stack">
        <ul className="flex flex-wrap gap-2" aria-label="Technologies">
          {STACK.map((t) => (
            <li key={t}>
              <Badge size="md">{t}</Badge>
            </li>
          ))}
        </ul>
      </Block>

      <section id="contact" aria-labelledby="contact-title" data-testid="how-contact">
        <Card variant="raised" padding="lg" className="flex flex-col gap-5 md:flex-row md:items-center md:justify-between">
          <div className="space-y-1.5">
            <h2 id="contact-title" className="text-h2">
              {CONTACT.title}
            </h2>
            <p className="text-body text-muted">{CONTACT.body}</p>
            <p className="text-body">
              <a href={`mailto:${AUTHOR.email}`} className="rounded font-medium text-accent underline-offset-4 hover:underline focus-ring">
                {AUTHOR.email}
              </a>
            </p>
          </div>
          <ContactLinks where="end" size="lg" />
        </Card>
      </section>
    </div>
  );
}
