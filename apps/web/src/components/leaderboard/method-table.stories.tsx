import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { expect, userEvent, within } from "storybook/test";
import { benchRows, passNote } from "@/lib/leaderboard/view";
import { MethodTable } from "./method-table";
import { storyRun } from "./story-data";

const run = storyRun();

const meta = {
  title: "Leaderboard/MethodTable",
  component: MethodTable,
  args: { rows: benchRows(run), tau: run.threshold.arcface, ceiling: run.ceiling, costBasis: run.costBasis },
} satisfies Meta<typeof MethodTable>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Playground: Story = {
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    const table = c.getByRole("table", { name: "Method comparison" });
    const rows = within(table).getAllByRole("row");
    // header + 2 methods + ceiling + 2 floors
    await expect(rows).toHaveLength(6);
    await expect(rows[1]).toHaveTextContent("InstantID");
    await expect(rows[1]).toHaveTextContent("94%");
    await expect(rows[1]).toHaveTextContent("81–100%");
    await expect(within(rows[1]).getByTestId("copies-badge-instantid")).toHaveTextContent("copies pose");
    await expect(rows[2]).toHaveTextContent("baseline");
    // Reference rows: the ceiling (a real photo) and each method's floor (vs other people).
    await expect(c.getByTestId("ref-ceiling")).toHaveTextContent("Real photo (ceiling)");
    await expect(c.getByTestId("ref-ceiling")).toHaveTextContent("0.74");
    await expect(c.getByTestId("ref-floor-instantid")).toHaveTextContent("InstantID vs other people (floor)");
    await expect(c.getByTestId("ref-floor-instantid")).toHaveTextContent("0.08");
    // The interval bars are labelled images (the numbers are also in text).
    await expect(within(table).getByRole("img", { name: /Identity pass rate 94%, 95% interval 81 to 100%/ })).toBeInTheDocument();
    // Sorting by pose copy (ascending first) puts prompt-only on top; reference rows stay below.
    await userEvent.click(within(table).getByRole("button", { name: /Pose copy/ }));
    const sorted = within(table).getAllByRole("row");
    await expect(sorted[1]).toHaveTextContent("Prompt only");
    await expect(sorted[3]).toHaveTextContent("Real photo (ceiling)");
    await expect(within(table).getByRole("columnheader", { name: /Pose copy/ })).toHaveAttribute("aria-sort", "ascending");
  },
};

export const NoIntervals: Story = {
  args: { rows: benchRows(storyRun((s) => (s.subjectCount = 2))) },
  play: async ({ canvasElement }) => {
    const table = within(canvasElement).getByRole("table");
    await expect(within(table).getAllByRole("row")[1]).toHaveTextContent("94%");
    await expect(table).not.toHaveTextContent("81–100%");
  },
};

/** threshold.warning: every pass rate carries the "τ may be lenient" note. */
export const LenientThreshold: Story = {
  args: (() => {
    const r = storyRun((s) => (s.threshold.warning = true));
    return { rows: benchRows(r), passNote: passNote(r) };
  })(),
  play: async ({ canvasElement }) => {
    // The table (the phone cards repeat the same cells, hidden at this width).
    const c = within(within(canvasElement).getByRole("table", { name: "Method comparison" }));
    await expect(c.getByTestId("pass-note-instantid")).toHaveTextContent("τ may be lenient on generated images");
    await expect(c.getByTestId("pass-note-prompt_only")).toHaveTextContent("τ may be lenient on generated images");
  },
};

export const ThreeMethods: Story = {
  args: {
    rows: benchRows(
      storyRun((s) => {
        s.leaderboard.push({ ...s.leaderboard[1], faceMethod: "lora", identityPassRate: 0.71, identityPassRateCi95: [0.55, 0.84], copiesReference: false });
      }),
    ),
  },
};
