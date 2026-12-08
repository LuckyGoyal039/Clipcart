import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { expect, within } from "storybook/test";
import { Page, scaleTheme, Section } from "./token-docs";

const STEPS = [0.5, 1, 1.5, 2, 3, 4, 5, 6, 8, 10, 12, 16, 20, 24];

function Spacing() {
  return (
    <Page title="Spacing" intro="Tailwind's 4px base: p-1 = 4px, p-4 = 16px. Two layout names sit on top: page-x (side gutter) and section (gap between page sections).">
      <Section title="Scale">
        <ul className="space-y-1.5">
          {STEPS.map((n) => (
            <li key={n} className="flex items-center gap-3">
              <span className="w-10 font-mono text-caption text-muted">{n}</span>
              <span className="w-14 font-mono text-caption text-muted">{n * 4}px</span>
              <span className="h-3 rounded-sm bg-accent" style={{ width: `calc(var(--spacing) * ${n})` }} />
            </li>
          ))}
        </ul>
      </Section>
      <Section title="Layout names">
        <ul className="space-y-1.5 font-mono text-caption">
          <li className="flex items-center gap-3">
            <span className="w-28">px-page-x</span>
            <span className="text-muted">{scaleTheme["--spacing-page-x"]}</span>
            <span className="h-3 w-page-x rounded-sm bg-info" data-testid="space-page-x" />
          </li>
          <li className="flex items-center gap-3">
            <span className="w-28">py-section</span>
            <span className="text-muted">{scaleTheme["--spacing-section"]}</span>
            <span className="h-3 w-section rounded-sm bg-info" />
          </li>
        </ul>
      </Section>
    </Page>
  );
}

const meta = { title: "Tokens/Spacing", component: Spacing } satisfies Meta<typeof Spacing>;
export default meta;

export const SpacingScale: StoryObj<typeof meta> = {
  name: "Spacing",
  play: async ({ canvasElement }) => {
    await expect(getComputedStyle(within(canvasElement).getByTestId("space-page-x")).width).toBe("24px");
  },
};
