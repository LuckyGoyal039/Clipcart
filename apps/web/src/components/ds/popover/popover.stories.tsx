import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { expect, screen, userEvent, waitFor, within } from "storybook/test";
import { Button } from "../button/button";
import { Field } from "../field/field";
import { Input } from "../input/input";
import { Popover } from "./popover";

const meta = {
  title: "Overlays/Popover",
  component: Popover,
  args: {
    label: "Seed options",
    trigger: <Button variant="secondary">Seed options</Button>,
    children: (
      <Field label="Seed">
        <Input placeholder="random" />
      </Field>
    ),
  },
  parameters: { layout: "centered" },
} satisfies Meta<typeof Popover>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Playground: Story = {};

export const Keyboard: Story = {
  args: { testId: "pop" },
  play: async ({ canvasElement }) => {
    const trigger = within(canvasElement).getByRole("button", { name: "Seed options" });
    await userEvent.tab();
    await userEvent.keyboard("{Enter}");
    const panel = await screen.findByTestId("pop");
    await expect(panel).toHaveAttribute("role", "dialog");
    await expect(panel).toHaveAccessibleName("Seed options");
    await waitFor(() => expect(within(panel).getByLabelText("Seed")).toHaveFocus());
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByTestId("pop")).toBeNull());
    await expect(trigger).toHaveFocus();
  },
};
