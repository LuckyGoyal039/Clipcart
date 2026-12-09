import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { expect, within } from "storybook/test";
import { sampleMatrix } from "@/lib/leaderboard/view";
import { SampleGrid } from "./sample-grid";
import { storyRun } from "./story-data";

const meta = { title: "Leaderboard/SampleGrid", component: SampleGrid, args: { matrix: sampleMatrix(storyRun()) } } satisfies Meta<typeof SampleGrid>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Playground: Story = {
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(c.getAllByTestId("sample-img")).toHaveLength(24);
    await expect(c.getAllByRole("img", { name: /^Reference photo of synthetic subject S01$/ })).toHaveLength(8);
    await expect(c.getByRole("img", { name: /^Close-up: InstantID output for subject S01, seed 1001, ArcFace/ })).toHaveAttribute("loading", "lazy");
  },
};

/** A failed generation leaves a labelled gap instead of shifting the columns. */
export const WithGap: Story = {
  args: { matrix: sampleMatrix(storyRun((s) => (s.samples = s.samples.filter((x) => !(x.category === "closeup" && x.faceMethod === "prompt_only"))))) },
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByRole("img", { name: "Prompt only: no image (the generation failed)" })).toBeInTheDocument();
  },
};
