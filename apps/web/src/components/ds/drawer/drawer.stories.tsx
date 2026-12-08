import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { expect, screen, userEvent, waitFor, within } from "storybook/test";
import { Button } from "../button/button";
import { Drawer } from "./drawer";

const meta = {
  title: "Overlays/Drawer",
  component: Drawer,
  args: {
    title: "InstantID · run 42",
    description: "Mean ArcFace 0.58 over 64 images.",
    trigger: <Button variant="secondary">Open details</Button>,
    children: <p>Per-prompt breakdown goes here.</p>,
  },
  parameters: { layout: "centered" },
} satisfies Meta<typeof Drawer>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Playground: Story = {};

export const Sides: Story = {
  render: (args) => (
    <div className="flex gap-2">
      {(["left", "right", "bottom"] as const).map((s) => (
        <Drawer key={s} {...args} side={s} title={`From the ${s}`} trigger={<Button variant="outline">{s}</Button>} />
      ))}
    </div>
  ),
};

export const Keyboard: Story = {
  args: { testId: "drawer" },
  play: async ({ canvasElement }) => {
    const trigger = within(canvasElement).getByRole("button", { name: "Open details" });
    await userEvent.click(trigger);
    const d = await screen.findByRole("dialog", { name: "InstantID · run 42" });
    await expect(d).toBe(screen.getByTestId("drawer"));
    await waitFor(() => expect(d.contains(document.activeElement)).toBe(true));
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await expect(trigger).toHaveFocus();
  },
};
