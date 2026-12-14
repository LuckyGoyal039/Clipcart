import { ArrowRight, BriefcaseBusiness, CodeXml, Mail } from "lucide-react";
import type { ReactNode } from "react";
import { Badge } from "@/components/ds/badge/badge";
import { Card } from "@/components/ds/card/card";
import { LinkButton } from "@/components/ds/link-button/link-button";
import {
  ARCHITECTURE,
  COMPONENTS,
  CONTACT,
  COST_CHART,
  FACE_CHART,
  IO_ROWS,
  RESULTS_LINK,
  STACK,
  TIME_CHART,
  TOTAL_COST,
  USE_CASES,
} from "@/lib/how-it-works";
import { AUTHOR, REPO_URL } from "@/lib/site";
import { ArchitectureDiagram } from "./architecture-diagram";
import { BarChart } from "./bar-chart";
import { FeatureTable } from "./feature-table";

/** The small accent label above a heading. */
export function Eyebrow({ children }: { children: ReactNode }) {
  return <p className="text-caption font-semibold uppercase tracking-wider text-accent">{children}</p>;
}

/** One titled block of the page: a <section> named by its <h2> (a landmark region). */
function Block({ id, eyebrow, title, description, children }: { id: string; eyebrow: string; title: string; description?: ReactNode; children: ReactNode }) {
  return (
    <section id={id} aria-labelledby={`${id}-title`} data-testid={`how-${id}`} className="scroll-mt-20 space-y-5">
      <div className="space-y-1.5">
        <Eyebrow>{eyebrow}</Eyebrow>
        <h2 id={`${id}-title`} className="text-h2">
          {title}
        </h2>
        {description && <p className="max-w-3xl text-body text-muted">{description}</p>}
      </div>
      {children}
    </section>
  );
}

/** Email, GitHub and (when set) LinkedIn. `where` keeps the test ids apart (hero strip vs closing card). */
export function ContactLinks({ where, size = "md" }: { where: "top" | "end"; size?: "md" | "lg" }) {
  return (
    <div className="flex flex-wrap gap-2.5">
      <LinkButton href={`mailto:${AUTHOR.email}`} variant={where === "end" ? "primary" : "secondary"} size={size} leadingIcon={Mail} testId={`how-email-${where}`}>
        {CONTACT.emailLabel}
      </LinkButton>
      <LinkButton href={REPO_URL} external variant="secondary" size={size} leadingIcon={CodeXml} testId={`how-repo-link-${where}`}>
        {CONTACT.repoLabel}
      </LinkButton>
      {AUTHOR.linkedinUrl && (
        <LinkButton href={AUTHOR.linkedinUrl} external variant="secondary" size={size} leadingIcon={BriefcaseBusiness} testId={`how-linkedin-${where}`}>
          {CONTACT.linkedinLabel}
        </LinkButton>
      )}
    </div>
  );
}

function SmallCard({ title, children }: { title: string; children: ReactNode }) {
  return (
    <Card className="h-full" padding="md">
      <h3 className="text-h3">{title}</h3>
      <div className="mt-1.5 text-body text-muted">{children}</div>
    </Card>
  );
}

/** The /how-it-works (system design) sections under the hero. All text comes from lib/how-it-works.ts. */
export function HowItWorksView() {
  return (
    <div className="space-y-section">
      <Block id="stack" eyebrow="Tech stack" title="What it's built with" description="A TypeScript web app for everything you click, and a Python worker for everything a GPU does.">
        <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {STACK.map((s) => (
            <li key={s.id}>
              <Card className="h-full" padding="md">
                <h3 className="text-caption font-semibold uppercase tracking-wider text-muted">{s.layer}</h3>
                <ul className="mt-3 flex flex-wrap gap-1.5" aria-label={s.layer}>
                  {s.items.map((t) => (
                    <li key={t}>
                      <Badge size="md">{t}</Badge>
                    </li>
                  ))}
                </ul>
              </Card>
            </li>
          ))}
        </ul>
      </Block>

      <Block id="what" eyebrow="What it does" title="Inputs in, media out" description='Every feature is one of these transformations. The ones marked "Not built" are listed on purpose, so the scope is clear.'>
        <FeatureTable rows={IO_ROWS} caption="Inputs in, media out" />
        <ul className="grid gap-3 md:grid-cols-3" aria-label="Use cases">
          {USE_CASES.map((u) => (
            <li key={u.id}>
              <SmallCard title={u.title}>{u.body}</SmallCard>
            </li>
          ))}
        </ul>
      </Block>

      <Block id="architecture" eyebrow="Architecture" title="How one request flows" description="The website never runs a model. It writes a job; a GPU worker that only exists while there is work picks it up.">
        <ArchitectureDiagram testId="how-diagram" />
        <div className="grid gap-3 lg:grid-cols-2">
          <Card padding="md">
            <h3 className="text-h3">Step by step</h3>
            <ol className="mt-3 space-y-2.5" aria-label={ARCHITECTURE.label} data-testid="how-steps">
              {ARCHITECTURE.steps.map((s, i) => (
                <li key={s.id} className="flex gap-3 text-body text-muted">
                  <span aria-hidden className="grid size-6 shrink-0 place-items-center rounded-full bg-cta font-mono text-caption font-bold text-cta-fg">
                    {i + 1}
                  </span>
                  <span>
                    <b className="font-semibold text-fg">{s.title}:</b> {s.body}
                  </span>
                </li>
              ))}
            </ol>
          </Card>
          <div className="grid gap-3">
            <SmallCard title="Why this shape">
              <ol className="list-decimal space-y-1.5 pl-5">
                {ARCHITECTURE.why.map((w) => (
                  <li key={w.id}>
                    <b className="font-semibold text-fg">{w.title}</b> {w.body}
                  </li>
                ))}
              </ol>
            </SmallCard>
            <SmallCard title="Models">
              <ul className="list-disc space-y-1.5 pl-5">
                {ARCHITECTURE.models.map((m) => (
                  <li key={m.id}>
                    <b className="font-semibold text-fg">{m.title}</b> {m.body}
                  </li>
                ))}
              </ul>
            </SmallCard>
          </div>
        </div>
      </Block>

      <Block id="components" eyebrow="Components" title="What each part does" description="Each box from the diagram, in plain words.">
        <ul className="grid gap-3 md:grid-cols-2">
          {COMPONENTS.map((c) => (
            <li key={c.id}>
              <SmallCard title={c.title}>
                {c.body && <p>{c.body}</p>}
                {c.points && (
                  <ul className="list-disc space-y-1 pl-5">
                    {c.points.map((p) => (
                      <li key={p}>{p}</li>
                    ))}
                  </ul>
                )}
              </SmallCard>
            </li>
          ))}
        </ul>
      </Block>

      <Block id="numbers" eyebrow="Measurements" title="Real runs, real numbers" description="Measured end to end through the live web app on Modal, from a cold GPU container. Hover or focus a bar for the breakdown.">
        <BarChart data={TIME_CHART} testId="how-chart-time" />
        <div className="grid gap-3 lg:grid-cols-2">
          <BarChart data={COST_CHART} testId="how-chart-cost" />
          <BarChart
            data={FACE_CHART}
            testId="how-chart-face"
            footer={
              <LinkButton href={RESULTS_LINK.href} variant="secondary" size="sm" trailingIcon={ArrowRight} testId="how-results-link" className="mt-4">
                {RESULTS_LINK.label}
              </LinkButton>
            }
          />
        </div>
        <Card padding="md" className="flex flex-wrap items-baseline gap-x-4 gap-y-1" testId="how-total-cost">
          <span className="font-mono text-h1 font-bold text-fg">{TOTAL_COST.value}</span>
          <span className="text-body text-muted">{TOTAL_COST.body}</span>
        </Card>
      </Block>

      <section id="contact" aria-labelledby="contact-title" data-testid="how-contact" className="scroll-mt-20">
        <Card variant="raised" padding="lg" className="flex flex-col gap-5 md:flex-row md:items-center md:justify-between">
          <div className="space-y-1.5">
            <Eyebrow>{CONTACT.eyebrow}</Eyebrow>
            <h2 id="contact-title" className="text-h2">
              {CONTACT.title}
            </h2>
            <p className="text-body text-muted">{CONTACT.body}</p>
          </div>
          <ContactLinks where="end" size="lg" />
        </Card>
      </section>
    </div>
  );
}
