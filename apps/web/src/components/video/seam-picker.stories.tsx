import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { expect, fn, userEvent, within } from "storybook/test";
import { SeamPicker } from "./seam-picker";

const meta = {
  title: "Video/SeamPicker",
  component: SeamPicker,
  args: { scene: 2, value: "cut", onValueChange: fn(), sameSequence: true, endFrame: true },
  decorators: [(S) => <div style={{ maxWidth: 560 }}><S /></div>],
} satisfies Meta<typeof SeamPicker>;
export default meta;
type Story = StoryObj<typeof meta>;

/** Inside one sequence: all three joins; picking one reports it. */
export const InsideASequence: Story = {
  play: async ({ canvasElement, args }) => {
    const c = within(canvasElement);
    await expect(c.getByRole("radiogroup", { name: "Join into scene 2" })).toBeInTheDocument();
    await expect(c.getByTestId("story-seam-continue")).toBeEnabled();
    await userEvent.click(c.getByTestId("story-seam-dissolve"));
    await expect(args.onValueChange).toHaveBeenCalledWith("dissolve");
  },
};

/** Between sequences (the default is a dissolve): Continue is off and says why. */
export const BetweenSequences: Story = {
  args: { value: "dissolve", sameSequence: false },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(c.getByTestId("story-seam-continue")).toBeDisabled();
    await expect(c.getByTestId("story-seam-continue")).toHaveAttribute("title", "Continue only works inside one sequence.");
  },
};

/** An engine without end frames cannot continue a shot. */
export const NoEndFrame: Story = {
  args: { endFrame: false },
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByTestId("story-seam-continue")).toBeDisabled();
  },
};
