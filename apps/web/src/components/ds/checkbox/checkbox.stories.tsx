import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { expect, userEvent, within } from "storybook/test";
import { LONG, Stack } from "../_story/helpers";
import { Checkbox } from "./checkbox";

const meta = {
  title: "Inputs/Checkbox",
  component: Checkbox,
  args: {
    label: "These are photos of me, and I agree to their use for generating images.",
    description: "You can delete them at any time.",
    testId: "consent-checkbox",
  },
} satisfies Meta<typeof Checkbox>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Playground: Story = {};

export const States: Story = {
  render: () => (
    <Stack>
      <Checkbox label="Checked" defaultChecked />
      <Checkbox label="Indeterminate" indeterminate testId="indeterminate" />
      <Checkbox label="Disabled" disabled />
      <Checkbox label="Disabled and checked" disabled defaultChecked />
      <Checkbox label="Invalid" invalid />
      <div className="w-64">
        <Checkbox label={LONG} />
      </div>
    </Stack>
  ),
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect((c.getByTestId("indeterminate") as HTMLInputElement).indeterminate).toBe(true);
    await expect(c.getByLabelText("Disabled")).toBeDisabled();
    await expect(c.getByLabelText("Invalid")).toHaveAttribute("aria-invalid", "true");
  },
};

/** The consent contract: the test id is on a native checkbox input. */
export const Keyboard: Story = {
  play: async ({ canvasElement }) => {
    const box = within(canvasElement).getByTestId("consent-checkbox") as HTMLInputElement;
    await expect(box.tagName).toBe("INPUT");
    await expect(box.type).toBe("checkbox");
    await userEvent.tab();
    await expect(box).toHaveFocus();
    await userEvent.keyboard(" ");
    await expect(box).toBeChecked();
    await userEvent.click(within(canvasElement).getByText(/These are photos of me/));
    await expect(box).not.toBeChecked();
  },
};
