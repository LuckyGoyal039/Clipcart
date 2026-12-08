import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { expect, userEvent, within } from "storybook/test";
import { Stack } from "../_story/helpers";
import { Switch } from "./switch";

const meta = {
  title: "Inputs/Switch",
  component: Switch,
  args: { label: "Keep seed", description: "Reuse the same seed for the next run." },
} satisfies Meta<typeof Switch>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Playground: Story = {};

export const Matrix: Story = {
  render: () => (
    <Stack>
      <Switch label="Medium off" />
      <Switch label="Medium on" defaultChecked />
      <Switch label="Small off" size="sm" />
      <Switch label="Small on" size="sm" defaultChecked />
      <Switch label="Label after the track" labelPosition="end" />
    </Stack>
  ),
};

export const States: Story = {
  render: () => (
    <Stack>
      <Switch label="Disabled" disabled />
      <Switch label="Disabled on" disabled defaultChecked />
    </Stack>
  ),
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByRole("switch", { name: "Disabled" })).toBeDisabled();
  },
};

export const Keyboard: Story = {
  args: { testId: "keep-seed" },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    const sw = c.getByRole("switch", { name: /Keep seed/ });
    await expect(sw).toBe(c.getByTestId("keep-seed"));
    // Name is the label only; the description is a description (regression: both used to be the name).
    await expect(sw).toHaveAccessibleName("Keep seed");
    await expect(sw).toHaveAccessibleDescription("Reuse the same seed for the next run.");
    await expect(sw).not.toBeChecked();
    await userEvent.tab();
    await expect(sw).toHaveFocus();
    await userEvent.keyboard(" ");
    await expect(sw).toBeChecked();
    await userEvent.click(c.getByText("Keep seed"));
    await expect(sw).not.toBeChecked();
  },
};
