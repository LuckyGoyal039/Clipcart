import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { expect, within } from "storybook/test";
import { Page, palette, ratio, SCALES, STEPS } from "./token-docs";
import { parseColor, toHex } from "../../../styles/tokens/color";

function Palette() {
  return (
    <Page
      title="Colour palette"
      intro="Seven OKLCH scales, 50 (lightest) to 950 (darkest). Each is anchored on a colour the app already used. The numbers are the WCAG contrast of the shade against white and against ink-950; components use the semantic tokens, not these raw shades."
    >
      <div className="space-y-6">
        {SCALES.map((scale) => (
          <section key={scale} aria-label={`${scale} scale`} className="space-y-2">
            <h2 className="text-h3 capitalize">{scale}</h2>
            <ul className="grid grid-cols-4 gap-2 sm:grid-cols-6 lg:grid-cols-11">
              {STEPS.map((step) => {
                const name = `--color-${scale}-${step}`;
                const value = palette[name];
                const rgb = parseColor(value);
                const hex = rgb ? toHex(rgb) : value;
                return (
                  <li key={step} className="space-y-1" data-testid={`swatch-${scale}-${step}`}>
                    <div className="h-12 rounded-lg border border-line" style={{ background: value }} title={value} />
                    <div className="font-mono text-caption leading-tight">
                      <div className="font-medium">{step}</div>
                      <div className="text-muted">{hex}</div>
                      <div className="text-muted">W {ratio(hex, "#ffffff")?.toFixed(1)}</div>
                      <div className="text-muted">K {ratio(hex, "#08080b")?.toFixed(1)}</div>
                    </div>
                  </li>
                );
              })}
            </ul>
          </section>
        ))}
      </div>
    </Page>
  );
}

const meta = { title: "Tokens/Colors", component: Palette, parameters: { layout: "padded" } } satisfies Meta<typeof Palette>;
export default meta;

export const Colors: StoryObj<typeof meta> = {
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(c.getAllByRole("listitem")).toHaveLength(77);
    // The brand anchor is the light-theme accent text colour (dark lime).
    await expect(c.getByTestId("swatch-brand-700")).toHaveTextContent("#4d7c0f");
  },
};
