import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { expect, userEvent, within } from "storybook/test";
import { rankMethods } from "@/lib/leaderboard/view";
import { MethodTable } from "./method-table";
import { storyRun } from "./story-data";

const run = storyRun();

const meta = {
  title: "Leaderboard/MethodTable",
  component: MethodTable,
  args: { methods: rankMethods(run), tau: run.threshold.arcface, ceiling: run.ceiling, costBasis: run.costBasis },
} satisfies Meta<typeof MethodTable>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Playground: Story = {
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    const table = c.getByRole("table", { name: "Method comparison" });
    const rows = within(table).getAllByRole("row");
    await expect(rows).toHaveLength(3);
    await expect(rows[1]).toHaveTextContent("InstantID");
    await expect(rows[1]).toHaveTextContent("94%");
    await expect(rows[1]).toHaveTextContent("81–100%");
    await expect(within(rows[1]).getByTestId("copies-badge-instantid")).toHaveTextContent("copies pose");
    await expect(rows[2]).toHaveTextContent("baseline");
    // The interval bars are labelled images (the numbers are also in text).
    await expect(within(table).getByRole("img", { name: /Identity pass rate 94%, 95% interval 81 to 100%/ })).toBeInTheDocument();
    // Sorting by pose copy (ascending first) puts prompt-only on top.
    await userEvent.click(within(table).getByRole("button", { name: /Pose copy/ }));
    await expect(within(table).getAllByRole("row")[1]).toHaveTextContent("Prompt only");
    await expect(within(table).getByRole("columnheader", { name: /Pose copy/ })).toHaveAttribute("aria-sort", "ascending");
  },
};

export const NoIntervals: Story = {
  args: { methods: rankMethods(storyRun((s) => (s.subjectCount = 2))) },
  play: async ({ canvasElement }) => {
    const table = within(canvasElement).getByRole("table");
    await expect(within(table).getAllByRole("row")[1]).toHaveTextContent("94%");
    await expect(table).not.toHaveTextContent("81–100%");
  },
};

export const ThreeMethods: Story = {
  args: {
    methods: rankMethods(
      storyRun((s) => {
        s.leaderboard.push({ ...s.leaderboard[1], faceMethod: "lora", identityPassRate: 0.71, identityPassRateCi95: [0.55, 0.84], copiesReference: false });
      }),
    ),
  },
};
