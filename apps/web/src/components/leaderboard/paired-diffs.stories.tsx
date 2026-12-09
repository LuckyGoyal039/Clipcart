import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { expect, within } from "storybook/test";
import { pairedDiffs } from "@/lib/leaderboard/view";
import { PairedDiffs } from "./paired-diffs";
import { storyRun } from "./story-data";

const meta = { title: "Leaderboard/PairedDiffs", component: PairedDiffs, args: { diffs: pairedDiffs(storyRun()) } } satisfies Meta<typeof PairedDiffs>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Playground: Story = {
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(c.getByTestId("diff-identityPassRate")).toHaveTextContent("+94 pts");
    await expect(c.getByTestId("diff-identityPassRate")).toHaveTextContent("InstantID ahead");
    await expect(c.getByTestId("diff-clipMean")).toHaveTextContent("Prompt only ahead");
    await expect(c.getByRole("img", { name: /^InstantID is ahead on identity pass rate/ })).toBeInTheDocument();
  },
};

export const Unclear: Story = {
  args: {
    diffs: pairedDiffs(
      storyRun((s) => {
        for (const d of s.pairedDiff) {
          d.value = 0.02;
          d.ci95 = [-0.08, 0.12];
        }
      }),
    ),
  },
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getAllByText("No clear difference")).toHaveLength(4);
  },
};
