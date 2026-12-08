import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { expect, within } from "storybook/test";
import { Stack } from "../_story/helpers";
import { Stepper, stepStatus } from "./stepper";

const STAGES = [
  { id: "queued", label: "Queued" },
  { id: "loading", label: "Loading model" },
  { id: "generating", label: "Generating" },
  { id: "scoring", label: "Scoring faces", description: "ArcFace + face detection" },
];

const meta = { title: "Feedback/Stepper", component: Stepper, args: { steps: STAGES, current: 2, label: "Generation stages" } } satisfies Meta<typeof Stepper>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Playground: Story = {};

export const States: Story = {
  render: () => (
    <Stack>
      <Stepper steps={STAGES} current={2} label="Active" testId="active" />
      <Stepper steps={STAGES} current={3} state="done" label="Done" />
      <Stepper steps={STAGES} current={1} state="failed" label="Failed" testId="failed" />
      <Stepper steps={STAGES} current={2} state="canceled" label="Canceled" />
      <Stepper steps={STAGES} current={2} orientation="vertical" label="Vertical" />
    </Stack>
  ),
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    const active = within(c.getByTestId("active")).getAllByRole("listitem");
    await expect(active[2]).toHaveAttribute("aria-current", "step");
    await expect(active[0]).toHaveTextContent("(done)");
    await expect(active[3]).toHaveTextContent("(not started)");
    const failed = within(c.getByTestId("failed")).getAllByRole("listitem");
    await expect(failed[1]).toHaveAttribute("data-state", "failed");
    await expect(failed[1]).not.toHaveAttribute("aria-current");
    await expect([stepStatus(0, 0, "done"), stepStatus(5, 2), stepStatus(2, 2, "canceled")]).toEqual(["done", "todo", "canceled"]);
  },
};
