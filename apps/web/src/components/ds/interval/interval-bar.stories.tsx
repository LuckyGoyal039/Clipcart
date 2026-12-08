import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { expect, within } from "storybook/test";
import { Stack } from "../_story/helpers";
import { axisPercent, IntervalBar, IntervalCell } from "./interval-bar";

const meta = {
  title: "Data/IntervalBar",
  component: IntervalBar,
  args: { value: 0.62, ci: [0.48, 0.74], color: 1, label: "0.62, 95% interval 0.48 to 0.74" },
  decorators: [(Story) => <div className="max-w-xs">{Story()}</div>],
} satisfies Meta<typeof IntervalBar>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Playground: Story = {
  play: async ({ canvasElement }) => {
    const bar = within(canvasElement).getByRole("img", { name: "0.62, 95% interval 0.48 to 0.74" });
    const dot = bar.querySelector<HTMLElement>("[data-part=dot]")!;
    const whisker = bar.querySelector<HTMLElement>("[data-part=whisker]")!;
    await expect(dot.style.left).toBe("62%");
    await expect(whisker.style.left).toBe("48%");
    await expect(parseFloat(whisker.style.width)).toBeCloseTo(26, 5);
  },
};

export const States: Story = {
  render: () => (
    <Stack>
      <IntervalBar value={0.94} ci={[0.81, 1]} color={1} ticks={[{ value: 0.31, label: "τ" }]} />
      <IntervalBar value={0.1} ci={null} color={2} />
      <IntervalBar value={null} ci={null} />
      <IntervalBar value={1.4} ci={[-0.5, 2]} color={3} />
      <IntervalBar value={0.41} ci={[0.36, 0.47]} domain={[-1, 1]} zero color={1} testId="diff" />
      <IntervalBar value={-3.06} ci={[-3.97, -2.22]} domain={[-5, 5]} zero color={2} />
    </Stack>
  ),
  play: async ({ canvasElement }) => {
    // Without a label the bar is decorative; out-of-range values are clamped to the track.
    const all = canvasElement.querySelectorAll<HTMLElement>("[aria-hidden=true] [data-part=dot]");
    await expect(all.length).toBe(5);
    await expect(all[2].style.left).toBe("100%");
    const diff = within(canvasElement).getByTestId("diff").querySelector<HTMLElement>("[data-part=dot]")!;
    await expect(diff.style.left).toBe("70.5%");
  },
};

export const Cell: Story = {
  render: () => (
    <div className="w-40">
      <IntervalCell value="94%" interval="81–100%" bar={<IntervalBar value={0.94} ci={[0.81, 1]} color={1} />} />
    </div>
  ),
};

/** Broken inputs never put NaN into a style: huge values clamp, an infinite axis falls back. */
export const Extremes: Story = {
  render: () => (
    <Stack>
      <IntervalBar value={1e308} ci={[-1e308, 1e308]} color={1} />
      <IntervalBar value={0.5} ci={[0.2, 0.8]} domain={[0, Number.POSITIVE_INFINITY]} color={2} />
      <IntervalBar value={Number.NaN} ci={[Number.NaN, 1]} ticks={[{ value: Number.NaN }]} />
    </Stack>
  ),
  play: async ({ canvasElement }) => {
    const styled = Array.from(canvasElement.querySelectorAll<HTMLElement>("[style]"));
    await expect(styled.length).toBeGreaterThan(0);
    for (const el of styled) await expect(el.getAttribute("style")).not.toMatch(/NaN|Infinity/);
    await expect(axisPercent(1e308, 0, 1)).toBe(100);
    await expect(axisPercent(-1e308, 0, 1)).toBe(0);
    await expect(axisPercent(0.5, 0, Number.POSITIVE_INFINITY)).toBe(50);
  },
};
