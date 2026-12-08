import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { expect, within } from "storybook/test";
import { Input } from "../input/input";
import { Stack } from "../_story/helpers";
import { Field } from "./field";

const meta = {
  title: "Inputs/Field",
  component: Field,
  args: { label: "Character name", hint: "Shown on your gallery cards.", children: <Input placeholder="Ana" /> },
} satisfies Meta<typeof Field>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Playground: Story = {};

export const States: Story = {
  render: () => (
    <Stack>
      <Field label="Required" required>
        <Input />
      </Field>
      <Field label="With error" error="Name is required." testId="error-field">
        <Input />
      </Field>
      <Field label="Disabled" disabled>
        <Input defaultValue="locked" />
      </Field>
      <Field label="Hidden label" hideLabel>
        <Input placeholder="Label is for screen readers only" />
      </Field>
      <Field label="With aside" aside={<span className="font-mono text-caption text-muted">0.80</span>}>
        <Input />
      </Field>
    </Stack>
  ),
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(c.getByLabelText(/Required/)).toBeRequired();
    await expect(c.getByLabelText("With error")).toHaveAttribute("aria-invalid", "true");
    await expect(c.getByLabelText("With error")).toHaveAccessibleDescription("Name is required.");
    await expect(c.getByLabelText("Disabled")).toBeDisabled();
    await expect(c.getByLabelText("Hidden label")).toBeInTheDocument();
    // The label keeps the 12px label size next to its colour (regression: twMerge dropped text-label).
    await expect(getComputedStyle(c.getByText("With error")).fontSize).toBe("12px");
  },
};

export const ExplicitId: Story = {
  args: { label: "Identity strength", id: "identity", children: <Input /> },
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByLabelText("Identity strength")).toHaveAttribute("id", "identity");
  },
};
