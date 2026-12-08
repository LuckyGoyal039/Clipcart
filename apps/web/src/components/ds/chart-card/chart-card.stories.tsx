import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { expect, within } from "storybook/test";
import { ChartCard, chartColor, type ChartSeries } from "./chart-card";

const SERIES: ChartSeries[] = [
  { key: "instantid", label: "InstantID", color: 1 },
  { key: "pulid", label: "PuLID", color: 2 },
  { key: "prompt", label: "Prompt only", color: 3 },
];
const DATA = { columns: ["Method", "Mean ArcFace", "p10"], rows: [["InstantID", 0.58, 0.41], ["PuLID", 0.61, 0.44], ["Prompt only", 0.08, null]] };

/** Placeholder bars (real chart bodies come in track C). */
function Bars() {
  return (
    <div className="flex h-full items-end gap-6 px-4">
      {DATA.rows.map((r, i) => (
        <div key={String(r[0])} className="flex-1 rounded-t-lg" style={{ height: `${Number(r[1]) * 100}%`, background: chartColor(SERIES[i].color) }} />
      ))}
    </div>
  );
}

const meta = {
  title: "Data/ChartCard",
  component: ChartCard,
  args: { title: "Mean ArcFace by method", description: "Higher is closer to the reference face.", series: SERIES, data: DATA, children: <Bars /> },
} satisfies Meta<typeof ChartCard>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Playground: Story = {
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(c.getByRole("figure", { name: /Mean ArcFace by method/ })).toBeInTheDocument();
    const table = c.getByRole("table", { name: "Mean ArcFace by method" });
    await expect(within(table).getByRole("rowheader", { name: "Prompt only" })).toBeInTheDocument();
    await expect(within(table).getAllByRole("cell").at(-1)).toHaveTextContent("—");
  },
};

export const States: Story = {
  render: (args) => (
    <div className="grid gap-4 md:grid-cols-3">
      <ChartCard {...args} state="loading" height={120} />
      <ChartCard {...args} state="error" error="The bench API is down." height={120} />
      <ChartCard {...args} state="empty" height={120} />
    </div>
  ),
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByRole("alert")).toHaveTextContent("The bench API is down.");
  },
};
