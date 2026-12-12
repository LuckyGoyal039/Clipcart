import { CalendarDays, FlaskConical } from "lucide-react";
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { connection } from "next/server";
import { z } from "zod";
import { Alert } from "@/components/ds/alert/alert";
import { Badge } from "@/components/ds/badge/badge";
import { Footer } from "@/components/ds/footer/footer";
import { PageHeader } from "@/components/ds/page-header/page-header";
import { LeaderboardEmpty } from "@/components/leaderboard/leaderboard-empty";
import { LeaderboardView, Section } from "@/components/leaderboard/leaderboard-view";
import { Methodology } from "@/components/leaderboard/methodology";
import { PublicHeader } from "@/components/leaderboard/public-header";
import { Logo } from "@/components/logo";
import { date } from "@/lib/leaderboard/format";
import type { BenchmarkRun } from "@/lib/leaderboard/schema";
import { modeText } from "@/lib/leaderboard/view";
import { pageMetadata } from "@/lib/site";
import { describeDbError, getLatestPublishedRun, getPublishedRun } from "@/server/benchmarks";
import { log } from "@/server/log";

export const metadata: Metadata = pageMetadata({
  title: "Face-lock test results",
  description: "How well each face-lock method keeps a person's face, measured on synthetic and consented people with 95% intervals.",
  path: "/leaderboard",
});

type Load = { kind: "run"; run: BenchmarkRun } | { kind: "empty" } | { kind: "unavailable" };

async function load(runId: string | undefined): Promise<Load | "not_found"> {
  try {
    const run = runId ? await getPublishedRun(runId) : await getLatestPublishedRun();
    if (run) return { kind: "run", run };
    return runId ? "not_found" : { kind: "empty" };
  } catch (e) {
    // No database at build time, a missing table or an outage: the page still explains the method.
    log.error("leaderboard_unavailable", { reason: describeDbError(e) });
    return { kind: "unavailable" };
  }
}

/** Public (no login). The newest published run, or `?run=<uuid>` for a specific one. */
export default async function LeaderboardPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  await connection();
  const raw = (await searchParams).run;
  const runId = typeof raw === "string" ? raw : undefined;
  if (raw !== undefined && (runId === undefined || !z.uuid().safeParse(runId).success)) notFound();
  const state = await load(runId);
  if (state === "not_found") notFound();

  return (
    <div className="flex min-h-dvh flex-col bg-bg text-fg">
      <PublicHeader pathname="/leaderboard" />
      <main id="main" className="mx-auto w-full max-w-7xl flex-1 px-page-x pb-section pt-8 md:pt-12">
        <PageHeader
          eyebrow="Test bench"
          title="Face-lock test results"
          subtitle="Which method keeps a person's face best? Each method gets the same people, prompts and seeds; every number comes with a 95% interval."
          breadcrumbs={[{ label: "Home", href: "/" }, { label: "Test results" }]}
          actions={
            state.kind === "run" ? (
              <>
                <Badge size="md" tone="accent" icon={FlaskConical} testId="run-mode">
                  {modeText(state.run)}
                </Badge>
                <Badge size="md" icon={CalendarDays} testId="run-date">
                  {date(state.run.finishedAt)}
                </Badge>
              </>
            ) : undefined
          }
        />

        {state.kind === "run" && <LeaderboardView run={state.run} />}

        {state.kind !== "run" && (
          <div className="space-y-14">
            {state.kind === "empty" ? (
              <LeaderboardEmpty />
            ) : (
              <Alert tone="warn" title="Results unavailable" testId="leaderboard-unavailable">
                The results could not be loaded right now. The method below does not depend on them; please try again later.
              </Alert>
            )}
            <Section id="methodology" title="How we measure">
              <Methodology run={null} />
            </Section>
          </div>
        )}
      </main>
      <Footer
        brand={<Logo />}
        links={[
          { label: "Home", href: "/" },
          { label: "System design", href: "/how-it-works" },
          { label: "Test results", href: "/leaderboard" },
          { label: "Sign in", href: "/sign-in" },
        ]}
        note="Synthetic or consented subjects only."
      />
    </div>
  );
}
