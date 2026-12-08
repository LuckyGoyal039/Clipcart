import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { expect, within } from "storybook/test";
import { Page, scaleTheme, Section } from "./token-docs";

const RADII = [
  ["chip", "rounded-chip"],
  ["control", "rounded-control"],
  ["card", "rounded-card"],
  ["panel", "rounded-panel"],
  ["pill", "rounded-pill"],
] as const;
const SHADOWS = [
  ["card", "shadow-card"],
  ["raised", "shadow-raised"],
  ["overlay", "shadow-overlay"],
  ["accent", "shadow-accent"],
] as const;

function RadiusShadow() {
  return (
    <Page title="Radius and shadow" intro="Radius by role (Tailwind's rounded-lg … rounded-3xl still work). Shadows are quiet; borders do most of the separation.">
      <Section title="Radius">
        <ul className="flex flex-wrap gap-4">
          {RADII.map(([n, c]) => (
            <li key={n} className="space-y-1 text-center">
              <div className={`h-16 w-24 border border-line-control bg-surface-2 ${c}`} data-testid={`radius-${n}`} />
              <div className="font-mono text-caption">{c}</div>
              <div className="font-mono text-caption text-muted">{scaleTheme[`--radius-${n}`]}</div>
            </li>
          ))}
        </ul>
      </Section>
      <Section title="Shadow">
        <ul className="flex flex-wrap gap-6 p-2">
          {SHADOWS.map(([n, c]) => (
            <li key={n} className="space-y-2 text-center">
              <div className={`h-16 w-28 rounded-card border border-line bg-surface ${c}`} />
              <div className="font-mono text-caption">{c}</div>
            </li>
          ))}
        </ul>
      </Section>
    </Page>
  );
}

const meta = { title: "Tokens/Radius and shadow", component: RadiusShadow } satisfies Meta<typeof RadiusShadow>;
export default meta;

export const RadiusAndShadow: StoryObj<typeof meta> = {
  name: "Radius and shadow",
  play: async ({ canvasElement }) => {
    await expect(getComputedStyle(within(canvasElement).getByTestId("radius-control")).borderTopLeftRadius).toBe("12px");
  },
};
