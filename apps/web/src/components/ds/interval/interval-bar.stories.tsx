import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { expect, within } from "storybook/test";
import { Stack } from "../_story/helpers";
import { IntervalBar, IntervalCell } from "./interval-bar";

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
