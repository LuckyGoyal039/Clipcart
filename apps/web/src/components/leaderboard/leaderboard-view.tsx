import type { ReactNode } from "react";
import type { BenchmarkRun } from "@/lib/leaderboard/schema";
import { benchRows, pairedDiffs, passNote, sampleMatrix } from "@/lib/leaderboard/view";
import { CategoryBreakdown } from "./category-breakdown";
import { LeaderboardOverview } from "./leaderboard-overview";
import { MethodTable } from "./method-table";
import { Methodology } from "./methodology";
import { PairedDiffs } from "./paired-diffs";
import { RunMeta } from "./run-meta";
import { SampleGrid } from "./sample-grid";

export function Section({ id, title, description, children }: { id: string; title: string; description?: ReactNode; children: ReactNode }) {
  return (
    <section id={id} aria-labelledby={`${id}-title`} className="scroll-mt-20 space-y-4">
      <div className="space-y-1">
        <h2 id={`${id}-title`} className="text-h2">
          {title}
        </h2>
        {description && <p className="max-w-3xl text-body text-muted">{description}</p>}
      </div>
      {children}
    </section>
  );
}

/** Everything about one published run, top to bottom. */
export function LeaderboardView({ run }: { run: BenchmarkRun }) {
  const diffs = pairedDiffs(run);
  const samples = sampleMatrix(run);
  return (
    <div className="space-y-14" data-testid="leaderboard">
      <LeaderboardOverview run={run} />

      <Section
        id="methods"
        title="Methods"
        description="Each value has its 95% interval under it. Bars show the value (dot) and interval (whisker); on ArcFace the ticks mark the pass threshold τ and a real photo's score. The reference rows under the methods show what a real photo of the same person scores (ceiling) and what each method's images score against other people (floor). Click a heading to sort."
      >
        <MethodTable rows={benchRows(run)} tau={run.threshold.arcface} ceiling={run.ceiling} costBasis={run.costBasis} passNote={passNote(run)} />
      </Section>

      {diffs.length > 0 && (
        <Section id="paired" title="Head to head">
          <PairedDiffs diffs={diffs} passNote={passNote(run)} />
        </Section>
      )}

      {run.byCategory.length > 0 && (
        <Section id="categories" title="By prompt category" description="The same comparison split by the kind of shot the prompt asks for.">
          <CategoryBreakdown run={run} />
        </Section>
      )}

      {samples.rows.length > 0 && (
        <Section id="samples" title="Samples" description="The same synthetic person, prompt and seed for each method, next to the reference photo the methods saw. Badges show the ArcFace score against held-out photos.">
          <SampleGrid matrix={samples} />
        </Section>
      )}

      <Section id="methodology" title="How we measure">
        <Methodology run={run} />
      </Section>

      <Section id="run" title="Run details">
        <RunMeta run={run} />
      </Section>
    </div>
  );
}
