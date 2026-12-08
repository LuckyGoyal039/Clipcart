import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { expect, within } from "storybook/test";
import { Page, scaleTheme } from "./token-docs";

const STYLES = ["display", "h1", "h2", "h3", "body", "caption", "label"] as const;
const cls: Record<(typeof STYLES)[number], string> = {
  display: "text-display",
  h1: "text-h1",
  h2: "text-h2",
  h3: "text-h3",
  body: "text-body",
  caption: "text-caption",
  label: "text-label uppercase",
};

function Typography() {
  return (
    <Page title="Typography" intro="Geist Sans for everything, Geist Mono for numbers, seeds and ids (tabular-nums). Each style sets size, line height, tracking and weight together.">
      <ul className="space-y-5">
        {STYLES.map((s) => (
          <li key={s} className="grid gap-2 border-t border-line pt-4 sm:grid-cols-[10rem_1fr]">
            <div className="font-mono text-caption text-muted">
              <div className="text-fg">text-{s}</div>
              <div>{scaleTheme[`--text-${s}`]}</div>
              <div>lh {scaleTheme[`--text-${s}--line-height`] ?? "—"}</div>
            </div>
            <p className={cls[s]} data-testid={`type-${s}`}>
              {s === "label" ? "Face method" : "A portrait of you in Tokyo at night"}
            </p>
          </li>
        ))}
        <li className="grid gap-2 border-t border-line pt-4 sm:grid-cols-[10rem_1fr]">
          <div className="font-mono text-caption text-fg">font-mono</div>
          <p className="font-mono text-body tabular-nums">seed 1234567890 · 0.62 ArcFace</p>
        </li>
      </ul>
    </Page>
  );
}

const meta = { title: "Tokens/Typography", component: Typography } satisfies Meta<typeof Typography>;
export default meta;

export const TypeScale: StoryObj<typeof meta> = {
  name: "Typography",
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(getComputedStyle(c.getByTestId("type-display")).fontSize).toBe("48px");
    await expect(getComputedStyle(c.getByTestId("type-body")).fontSize).toBe("14px");
  },
};
