import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { expect, userEvent, within } from "storybook/test";
import { CategoryBreakdown } from "./category-breakdown";
import { storyRun } from "./story-data";

const meta = { title: "Leaderboard/CategoryBreakdown", component: CategoryBreakdown, args: { run: storyRun() } } satisfies Meta<typeof CategoryBreakdown>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Playground: Story = {
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(c.getByRole("figure", { name: "Pass rate by prompt category" })).toBeInTheDocument();
    const table = c.getByRole("table", { name: "Pass rate by prompt category" });
    await expect(within(table).getAllByRole("rowheader")).toHaveLength(8);
    await expect(within(table).getByRole("rowheader", { name: "Profile" })).toBeInTheDocument();
    // Switch the metric with the keyboard-accessible radio group.
    await userEvent.click(c.getByRole("radio", { name: "ArcFace" }));
    await expect(c.getByRole("figure", { name: "ArcFace by prompt category" })).toBeInTheDocument();
    await expect(c.getByTestId("category-chart")).toHaveTextContent("τ 0.31");
    await expect(c.getByRole("radio", { name: "ArcFace" })).toHaveAttribute("aria-checked", "true");
  },
};

export const Clip: Story = { args: { initialMetric: "clipMean" } };
