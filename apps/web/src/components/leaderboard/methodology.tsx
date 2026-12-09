import { BookOpen, Crosshair, Dices, Scale, ScanFace, Sigma, Users } from "lucide-react";
import type { ReactNode } from "react";
import { Card } from "@/components/ds/card/card";
import { fixed, int, pct, pctRange, range } from "@/lib/leaderboard/format";
import { MEASURED } from "@/lib/leaderboard/metrics";
import type { BenchmarkRun } from "@/lib/leaderboard/schema";
import { costBasisText, settingsText, tauWidthText } from "@/lib/leaderboard/view";

function Section({ icon: Icon, title, children, id, wide }: { icon: typeof Users; title: string; children: ReactNode; id: string; wide?: boolean }) {
  return (
    <Card padding="lg" className={wide ? "min-w-0 space-y-3 md:col-span-2" : "min-w-0 space-y-3"} testId={`method-${id}`}>
      <h3 className="flex items-center gap-2 text-h3">
        <Icon aria-hidden className="h-4 w-4 text-accent" />
        {title}
      </h3>
      {/* anywhere: a long unbroken value (a GPU name, a cost basis) wraps instead of widening the page */}
      <div className="space-y-2.5 text-body text-muted [overflow-wrap:anywhere]">{children}</div>
    </Card>
  );
}

function Facts({ items }: { items: [string, ReactNode][] }) {
  return (
    <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 rounded-xl bg-surface-2 p-3 text-caption">
      {items.map(([k, v]) => (
        <div key={k} className="contents">
          <dt className="text-muted">{k}</dt>
          <dd className="min-w-0 break-all font-mono tabular-nums text-fg">{v}</dd>
        </div>
      ))}
    </dl>
  );
}

/** How the bench measures. With no run it explains the plan; with a run it adds the run's own numbers. */
export function Methodology({ run }: { run: BenchmarkRun | null }) {
  const th = run?.threshold;
  return (
    <div className="grid grid-cols-1 gap-4 md:grid-cols-2" data-testid="methodology">
      <Section icon={Users} title="Who is in the test" id="subjects">
        <p>
          Only <strong className="font-medium text-fg">synthetic people</strong> (made with SDXL, each photo its own render) or people who gave{" "}
          <strong className="font-medium text-fg">written consent to be shown</strong>. Private subjects never leave the owner&apos;s laptop: no row,
          no image and no number of theirs is published.
        </p>
        <p>Prompts never name anyone, and every method gets the same plain description of the person, so prompt-only is not a strawman.</p>
        {run && (
          <Facts
            items={[
              ["Subjects", `${run.subjectCount}${run.pools.length > 1 ? ` (${run.pools.map((p) => `${p.subjectCount} ${p.pool}`).join(", ")})` : run.pools[0] ? ` ${run.pools[0].pool}` : ""}`],
              ["Subject set", run.subjectSet],
            ]}
          />
        )}
      </Section>

      <Section icon={ScanFace} title="Scored against held-out photos" id="holdout">
        <p>
          The method sees one reference photo. Its output is scored against the <strong className="font-medium text-fg">mean of other photos</strong>{" "}
          of the same person that it never saw, so copying the reference photo does not count as keeping the face.
        </p>
        <p>
          A real held-out photo scores the <em>ceiling</em>; outputs compared with <em>other</em> people give each method&apos;s <em>floor</em>.
        </p>
        {run && <Facts items={[["Ceiling (real photo)", fixed(run.ceiling)], ...run.leaderboard.map((m): [string, string] => [`Floor, ${m.faceMethod}`, fixed(m.floor)])]} />}
      </Section>

      <Section icon={Crosshair} title="The pass threshold τ" id="threshold">
        <p>
          τ is the ArcFace score that strangers reach only 1% of the time, calibrated on a separate pool of identities that are never benchmarked. It is
          fixed before the run and never refitted on results.
        </p>
        {run && th ? (
          <Facts
            items={[
              ["τ (ArcFace)", `${fixed(th.arcface)} [${range(th.arcfaceCi95)}]`],
              ["τ (SFace)", th.sface == null ? "—" : `${fixed(th.sface)} [${range(th.sfaceCi95)}]`],
              ["False-match rate", `${pct(th.far)} target, ${pct(th.farObserved, 1)} observed [${pctRange(th.farObservedCi95, 1)}]`],
              ["Calibration", `${int(th.nIdentities)} identities, ${int(th.nImpostor)} impostor, ${int(th.nGenuine)} genuine scores`],
              [
                "Calibration gate",
                th.calibrationStatus === "provisional" && th.calibrationOverride
                  ? `Failed, accepted as provisional by the ${th.calibrationOverride.approvedBy} on ${th.calibrationOverride.date} (interval widths: ${tauWidthText(run)})`
                  : "Passed",
              ],
              ["True-match ceiling", `${pct(th.tarCeiling, 1)} [${pctRange(th.tarCeilingCi95, 1)}], optimistic`],
              ["Transfer check", `subjects ${pct(th.subjectFar, 1)}, outputs ${Object.values(th.floorFar).map((v) => pct(v, 1)).join(" / ") || "—"}`],
            ]}
          />
        ) : (
          <p>The page will show τ with its 95% interval, the number of calibration identities and scores, and how often τ matches the wrong person on generated images.</p>
        )}
        {th?.warning && <p className="text-warn">Generated faces matched other people above 3% at τ: treat pass rates as upper bounds.</p>}
      </Section>

      <Section icon={Sigma} title="95% intervals" id="intervals">
        <p>
          A <strong className="font-medium text-fg">crossed cluster bootstrap</strong>: each of 2,000 draws resamples whole people and whole prompts,
          so the intervals include how much results vary between people, not just between images. Methods share every draw, which makes the
          differences paired.
        </p>
        <p>With fewer than 8 people the intervals are optimistic; with fewer than 3 none are shown.</p>
        {run?.ciWarning && <Facts items={[["This run", run.ciWarning === "few_subjects" ? `${run.subjectCount} subjects: optimistic intervals` : "too few subjects: no intervals"]]} />}
      </Section>

      <Section icon={Dices} title="Pose copying" id="pose">
        <p>
          An image <em>copies the pose</em> when its face sits on the reference photo&apos;s keypoints (within 3% of the image) with the same head
          angles (within 10°). Prompt-only shows the chance level. A method copying more than 30 points above it is flagged, and its pass rate is also
          shown without those images.
        </p>
        <p>Profile prompts ask for a head turn, so there a copied pose is a failure.</p>
      </Section>


      <Section icon={Scale} title="Limits" id="limits">
        <ul className="list-disc space-y-1.5 pl-5">
          <li>{run?.draftSettings ? `Quick runs use draft settings (${settingsText(run)}); full runs use 1024 px and 30 steps.` : "Quick runs use draft settings (768 px, 16 steps); full runs use 1024 px and 30 steps."}</li>
          <li>CLIP ViT-B/32 shares OpenAI training data with SDXL&apos;s text encoder, so CLIP scores may favour SDXL&apos;s own style.</li>
          <li>Cost: {run ? costBasisText(run.costBasis) : "local GPU runs are not billed"}.</li>
          <li>InstantID and insightface models are for non-commercial research; this is a non-commercial engineering project.</li>
        </ul>
      </Section>
      {/* Without a run the empty state already lists what will be measured. */}
      {run && (
        <Section icon={BookOpen} title="What each column means" id="metrics" wide>
          <dl className="grid gap-x-8 gap-y-2.5 md:grid-cols-2">
            {MEASURED.map((m) => (
              <div key={m.id}>
                <dt className="font-medium text-fg">{m.name}</dt>
                <dd>{m.what}</dd>
              </div>
            ))}
          </dl>
        </Section>
      )}
    </div>
  );
}
