import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { expect, within } from "storybook/test";
import { EXEMPT, PAIRS, type Pair } from "../../../styles/tokens/pairs";
import { Page, ratio, RatioTag, resolved, Section } from "./token-docs";

function Sample({ p, theme }: { p: Pair; theme: "light" | "dark" }) {
  const fg = resolved(theme, p.fg);
  const bg = resolved(theme, p.bg);
  return (
    <span className="inline-flex h-8 w-20 items-center justify-center rounded-md border border-line" style={{ background: bg }}>
      {p.kind === "text" ? (
        <span className="text-caption font-medium" style={{ color: fg }}>
          Aa 12px
        </span>
      ) : (
        <span aria-hidden className="h-1 w-12 rounded-full" style={{ background: fg }} />
      )}
    </span>
  );
}

function PairTable({ pairs, exempt }: { pairs: (Pair & { why?: string })[]; exempt?: boolean }) {
  return (
    <table className="w-full text-left text-body">
      <thead className="text-caption text-muted">
        <tr>
          <th className="py-1 pr-3 font-medium">Foreground</th>
          <th className="py-1 pr-3 font-medium">On</th>
          <th className="py-1 pr-3 font-medium">Needs</th>
          <th className="py-1 pr-3 font-medium">Light</th>
          <th className="py-1 pr-3 font-medium">Dark</th>
          {exempt && <th className="py-1 font-medium">Why exempt</th>}
        </tr>
      </thead>
      <tbody>
        {pairs.map((p) => (
          <tr key={`${p.fg}${p.bg}`} className="border-t border-line" data-testid="pair-row">
            <td className="py-1.5 pr-3 font-mono text-caption">{p.fg}</td>
            <td className="py-1.5 pr-3 font-mono text-caption">{p.bg}</td>
            <td className="py-1.5 pr-3 font-mono text-caption text-muted">{p.min}:1</td>
            {(["light", "dark"] as const).map((t) => (
              <td key={t} className="py-1.5 pr-3">
                <span className="flex items-center gap-2">
                  {/* Exempt pairs fail on purpose, so they are drawn as a bar, never as real text. */}
                  <Sample p={exempt ? { ...p, kind: "non-text" } : p} theme={t} />
                  {exempt ? (
                    <span className="font-mono text-caption text-muted">{ratio(resolved(t, p.fg), resolved(t, p.bg))?.toFixed(2)}</span>
                  ) : (
                    <RatioTag value={ratio(resolved(t, p.fg), resolved(t, p.bg))} min={p.min} />
                  )}
                </span>
              </td>
            ))}
            {exempt && <td className="py-1.5 text-caption text-muted">{p.why}</td>}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function Contrast() {
  return (
    <Page
      title="Contrast"
      intro="Every pair the design system promises, in both themes. Text needs 4.5:1 (WCAG 1.4.3); control edges, focus rings, chart marks and score bands need 3:1 (1.4.11). The same list fails the unit tests (tokens.test.ts) if a value regresses."
    >
      <Section title={`Promised pairs (${PAIRS.length})`}>
        <PairTable pairs={PAIRS} />
      </Section>
      <Section title="Knowingly exempt">
        <PairTable pairs={EXEMPT} exempt />
      </Section>
    </Page>
  );
}

const meta = { title: "Tokens/Contrast", component: Contrast } satisfies Meta<typeof Contrast>;
export default meta;

export const ContrastPairs: StoryObj<typeof meta> = {
  name: "Contrast",
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(c.queryAllByText(/fail$/)).toHaveLength(0);
    await expect(c.getAllByText(/pass$/)).toHaveLength(PAIRS.length * 2);
  },
};
