import { FlaskConical } from "lucide-react";
import { Card } from "@/components/ds/card/card";
import { EmptyState } from "@/components/ds/empty-state/empty-state";
import { MEASURED } from "@/lib/leaderboard/metrics";

/** No published run yet: say so plainly and list what will be measured. */
export function LeaderboardEmpty() {
  return (
    <div className="space-y-6" data-testid="leaderboard-empty">
      <EmptyState
        icon={FlaskConical}
        title="First results coming soon"
        body="The first test-bench run is on its way. Once it is published, this page compares the face-lock methods on the same people, prompts and seeds, with 95% intervals."
      />
      <section aria-labelledby="will-measure" className="space-y-3">
        <h2 id="will-measure" className="text-h3">
          What will be measured
        </h2>
        <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {MEASURED.map((m) => (
            <li key={m.id}>
              <Card padding="md" className="h-full">
                <p className="text-body font-medium text-fg">{m.name}</p>
                <p className="mt-1 text-caption text-muted">{m.what}</p>
              </Card>
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}
