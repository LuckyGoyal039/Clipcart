/** Story-only data: the fake fixture run (see e2e/support/make-bench-fixture.py), with offline thumbnails. */
import { samplePhoto } from "@/components/ds/_story/helpers";
import fixture from "@/lib/leaderboard/fixture-run.json";
import { toPublicRun } from "@/lib/leaderboard/public-run";
import type { BenchmarkRun } from "@/lib/leaderboard/schema";

export function storyRun(edit: (s: typeof fixture) => void = () => {}): BenchmarkRun {
  const s = JSON.parse(JSON.stringify(fixture)) as typeof fixture;
  edit(s);
  const r = toPublicRun({ id: "5b0c1a52-7a3e-4d6f-9a0b-6c2d1e3f4a5b", name: s.name, mode: s.mode, status: "done", published: true, gitDirty: false, finishedAt: s.finishedAt, summary: s });
  if (!r.ok) throw new Error(`fixture refused: ${r.reason}`);
  const seeds: Record<string, number> = { reference: 0, instantid: 1, prompt_only: 3 };
  return { ...r.run, samples: r.run.samples.map((x, i) => ({ ...x, thumbUrl: samplePhoto((seeds[x.faceMethod] ?? 2) + (i % 2), 256, 256) })) };
}
