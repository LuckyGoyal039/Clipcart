import { ArrowRight, FlaskConical } from "lucide-react";
import { Card } from "@/components/ds/card/card";
import { EmptyState } from "@/components/ds/empty-state/empty-state";
import { LinkButton } from "@/components/ds/link-button/link-button";
import { MEASURED } from "@/lib/leaderboard/metrics";

/** No published run yet: say so plainly and list what will be measured. */
export function LeaderboardEmpty() {
  return (
    <div className="space-y-6" data-testid="leaderboard-empty">
      <EmptyState
        icon={FlaskConical}
        title="No published run yet"
        body="The full comparison is not on this site yet. The system design page has the first test numbers and explains how the face lock is measured."
        action={
          <LinkButton href="/how-it-works" variant="secondary" trailingIcon={ArrowRight} testId="leaderboard-empty-how-link">
            See the system design
          </LinkButton>
        }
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
