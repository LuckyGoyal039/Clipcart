import { Card } from "@/components/ds/card/card";
import { date, int, shortSha } from "@/lib/leaderboard/format";
import type { BenchmarkRun } from "@/lib/leaderboard/schema";
import { costBasisText, modeText, settingsText } from "@/lib/leaderboard/view";

/** Where the numbers came from: commit, prompt set, date, mode, hardware. */
export function RunMeta({ run }: { run: BenchmarkRun }) {
  const items: [string, React.ReactNode, string?][] = [
    ["Run", run.name],
    ["Finished", date(run.finishedAt)],
    ["Mode", modeText(run)],
    ["Settings", settingsText(run)],
    ["Git commit", <span key="sha" title={run.gitCommit}>{shortSha(run.gitCommit)}</span>, "git-commit"],
    ["Prompt set", run.promptSetVersion, "prompt-set"],
    ["Subject set", run.subjectSet],
    ["Subjects", int(run.subjectCount)],
    ["Images", `${int(run.imageCount)} in complete cells`],
    ["GPU", run.gpuType || "—"],
    ["Cost basis", costBasisText(run.costBasis)],
  ];
  return (
    <Card padding="lg" testId="run-meta">
      <dl className="grid gap-x-8 gap-y-3 sm:grid-cols-2 lg:grid-cols-3">
        {items.map(([k, v, id]) => (
          <div key={k} className="min-w-0">
            <dt className="text-label uppercase text-muted">{k}</dt>
            <dd className="mt-0.5 break-words font-mono text-caption text-fg" data-testid={id ? `run-${id}` : undefined}>
              {v}
            </dd>
          </div>
        ))}
      </dl>
    </Card>
  );
}
