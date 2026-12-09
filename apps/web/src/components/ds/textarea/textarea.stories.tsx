import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { expect, userEvent, within } from "storybook/test";
import { Field } from "../field/field";
import { LONG, Stack } from "../_story/helpers";
import { Textarea } from "./textarea";

const meta = {
  title: "Inputs/Textarea",
  component: Textarea,
  args: { placeholder: "walking down a rainy Tokyo street at night", "aria-label": "Prompt" },
} satisfies Meta<typeof Textarea>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Playground: Story = { args: { testId: "prompt-input" } };

export const States: Story = {
  render: () => (
    <Stack>
      <Field label="Disabled">
        <Textarea disabled defaultValue="Read only for now" />
      </Field>
      <Field label="Invalid" error="Prompt is too long.">
        <Textarea defaultValue={LONG} />
      </Field>
      <Field label="Resizable">
        <Textarea resize="vertical" rows={2} />
      </Field>
    </Stack>
  ),
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(c.getByLabelText("Invalid").className).toMatch(/border-bad/);
    await expect(c.getByLabelText("Disabled")).toBeDisabled();
  },
};

export const Keyboard: Story = {
  args: { testId: "prompt-input" },
  play: async ({ canvasElement }) => {
    const t = within(canvasElement).getByTestId("prompt-input");
    await userEvent.tab();
    await expect(t).toHaveFocus();
    await userEvent.keyboard("a portrait{Enter}second line");
    await expect(t).toHaveValue("a portrait\nsecond line");
  },
};
