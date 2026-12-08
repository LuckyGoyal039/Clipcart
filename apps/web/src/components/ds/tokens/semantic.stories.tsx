import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { expect, within } from "storybook/test";
import { Page, resolved, Section, semanticUtilities } from "./token-docs";

const GROUPS: { title: string; match: RegExp }[] = [
  { title: "Surfaces", match: /^--color-(bg|bg-elev|surface.*|overlay)$/ },
  { title: "Text", match: /^--color-(fg|muted|subtle|fg-inverse|fg-disabled)$/ },
  { title: "Lines and focus", match: /^--color-(line.*|focus)$/ },
  { title: "Accent", match: /^--color-accent.*$/ },
  { title: "Tones", match: /^--color-(ok|warn|bad|info)(-.*)?$/ },
  { title: "Score bands", match: /^--color-score-.*$/ },
  { title: "Chart series", match: /^--color-chart-.*$/ },
  { title: "Status aliases", match: /^--color-status-.*$/ },
];

function Swatch({ value }: { value: string }) {
  return <span className="inline-block h-8 w-14 rounded-md border border-line-strong" style={{ background: value }} title={value} />;
}

function Semantic() {
  const entries = Object.entries(semanticUtilities);
  return (
    <Page
      title="Semantic colours"
      intro="What a colour is for. Use these as Tailwind utilities (bg-surface, text-muted, border-line-control, bg-ok-subtle …). Light is the default; the dark column is what `.dark` on <html> (or on any subtree) switches to."
    >
      {GROUPS.map((g) => (
        <Section key={g.title} title={g.title}>
          <table className="w-full text-left text-body">
            <thead className="text-caption text-muted">
              <tr>
                <th className="py-1 pr-4 font-medium">Utility</th>
                <th className="py-1 pr-4 font-medium">Variable</th>
                <th className="py-1 pr-4 font-medium">Light</th>
                <th className="py-1 font-medium">Dark</th>
              </tr>
            </thead>
            <tbody>
              {entries
                .filter(([k]) => g.match.test(k))
                .map(([k, ref]) => {
                  const v = /var\((--[\w-]+)\)/.exec(ref)?.[1] ?? "";
                  return (
                    <tr key={k} className="border-t border-line">
                      <td className="py-1.5 pr-4 font-mono text-caption">{k.replace("--color-", "")}</td>
                      <td className="py-1.5 pr-4 font-mono text-caption text-muted">{v}</td>
                      {(["light", "dark"] as const).map((t) => (
                        <td key={t} className="py-1.5 pr-4">
                          <span className="flex items-center gap-2">
                            <Swatch value={resolved(t, v)} />
                            <span className="font-mono text-caption text-muted">{resolved(t, v)}</span>
                          </span>
                        </td>
                      ))}
                    </tr>
                  );
                })}
            </tbody>
          </table>
        </Section>
      ))}
    </Page>
  );
}

const meta = { title: "Tokens/Semantic", component: Semantic } satisfies Meta<typeof Semantic>;
export default meta;

export const SemanticColours: StoryObj<typeof meta> = {
  name: "Semantic",
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(c.getByText("line-control")).toBeInTheDocument();
    await expect(c.getAllByText("#8a8998").length).toBeGreaterThan(0); // dark fg-subtle, lifted for AA
  },
};
