import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { expect, within } from "storybook/test";
import { ChartCard, type ChartSeries } from "../chart-card/chart-card";
import { IntervalChart, type IntervalGroup } from "./interval-chart";

const SERIES: ChartSeries[] = [
  { key: "instantid", label: "InstantID", color: 1 },
  { key: "prompt_only", label: "Prompt only", color: 2 },
];
const CATS = ["Close-up", "Upper body", "Full body", "Profile", "Expression", "Style", "Lighting", "Accessories"];
const GROUPS: IntervalGroup[] = CATS.map((label, i) => ({
  key: label,
  label,
  points: [
    { series: "instantid", value: 0.5 + ((i * 7) % 5) / 20, ci: [0.35 + ((i * 7) % 5) / 20, 0.66 + ((i * 7) % 5) / 25] },
    { series: "prompt_only", value: 0.08 + (i % 3) / 40, ci: i === 3 ? null : [0.02, 0.16 + (i % 3) / 40] },
  ],
}));

const meta = {
  title: "Data/IntervalChart",
  component: IntervalChart,
  args: { groups: GROUPS, series: SERIES, domain: [0, 1], format: (v: number) => v.toFixed(2), marker: { value: 0.31, label: "τ 0.31" } },
} satisfies Meta<typeof IntervalChart>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Playground: Story = {
  play: async ({ canvasElement }) => {
    const rows = canvasElement.querySelectorAll("[data-group]");
    await expect(rows.length).toBe(8);
    await expect(canvasElement.querySelectorAll("[data-series=instantid]").length).toBe(8);
    await expect(canvasElement.textContent).toContain("τ 0.31");
  },
};

/** Inside ChartCard: the card gives the title, legend and the screen-reader table. */
export const InChartCard: Story = {
  render: (args) => (
    <ChartCard
      title="ArcFace by prompt category"
      description="Dots are means, whiskers are 95% intervals."
      series={SERIES}
      height={360}
      data={{ columns: ["Category", "InstantID", "Prompt only"], rows: GROUPS.map((g) => [g.label, ...g.points.map((p) => p.value)]) }}
    >
      <IntervalChart {...args} />
    </ChartCard>
  ),
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(c.getByRole("figure", { name: "ArcFace by prompt category" })).toBeInTheDocument();
    await expect(c.getByRole("table", { name: "ArcFace by prompt category" })).toBeInTheDocument();
  },
};

export const Narrow: Story = {
  decorators: [(Story) => <div className="w-80">{Story()}</div>],
  args: { format: (v: number) => `${Math.round(v * 100)}%`, marker: null },
};
