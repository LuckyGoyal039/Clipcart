import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { expect, within } from "storybook/test";
import { coherencyScene, storyCoherency } from "./__fixtures__/videos";
import { StoryCoherencyCard } from "./story-coherency";

const meta = {
  title: "Video/StoryCoherencyCard",
  component: StoryCoherencyCard,
  args: { coherency: storyCoherency() },
  decorators: [(S) => <div style={{ maxWidth: 384 }}><S /></div>],
} satisfies Meta<typeof StoryCoherencyCard>;
export default meta;
type Story = StoryObj<typeof meta>;

/** 82: Good, with the face identity and the weak / fallback counts. */
export const Good: Story = {
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(c.getByTestId("story-coherency")).toHaveAttribute("data-band", "Good");
    await expect(c.getByRole("meter", { name: "Coherency score" })).toHaveAttribute("aria-valuenow", "82");
    await expect(c.getByTestId("story-coherency-counts")).toHaveTextContent("Same face across scenes 71% · 1 weak · 1 fallback");
  },
};

export const Fair: Story = {
  args: { coherency: storyCoherency({ score: 66 }) },
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByTestId("story-coherency")).toHaveAttribute("data-band", "Fair");
  },
};

/** Poor, no face found anywhere (identity null). */
export const PoorNoFace: Story = {
  args: { coherency: storyCoherency({ score: 41, identity: null, weak: 0, scenes: [coherencyScene({ face: null }), coherencyScene({ face: null })] }) },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(c.getByTestId("story-coherency")).toHaveAttribute("data-band", "Poor");
    await expect(c.getByTestId("story-coherency-counts")).toHaveTextContent(/^0 weak · 0 fallback$/);
  },
};

/** Still rendering (no score yet): nothing is shown. */
export const Rendering: Story = {
  args: { coherency: storyCoherency({ score: null }) },
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).queryByTestId("story-coherency")).toBeNull();
  },
};
