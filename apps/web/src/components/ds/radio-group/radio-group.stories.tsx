import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { Lock, Sparkles } from "lucide-react";
import { useState } from "react";
import { expect, fn, userEvent, within } from "storybook/test";
import type { Option } from "../_internal/types";
import { Stack } from "../_story/helpers";
import { RadioGroup } from "./radio-group";

const OPTIONS: Option<string>[] = [
  { value: "instantid", label: "InstantID", description: "Locks the face to your reference photos.", icon: Lock, testId: "rg-instantid" },
  { value: "prompt_only", label: "Prompt only", description: "No face lock; a baseline to compare against.", icon: Sparkles, testId: "rg-prompt_only" },
  { value: "pulid", label: "PuLID", description: "Coming later.", disabled: true },
];

const meta = {
  title: "Inputs/RadioGroup",
  component: RadioGroup,
  args: { legend: "Face method", options: OPTIONS, value: "instantid", onValueChange: fn() },
} satisfies Meta<typeof RadioGroup<string>>;
export default meta;
type Story = StoryObj<typeof meta>;

function Controlled(props: Parameters<typeof RadioGroup<string>>[0]) {
  const [v, setV] = useState(props.value);
  return <RadioGroup {...props} value={v} onValueChange={(x) => (setV(x), props.onValueChange(x))} />;
}

export const Playground: Story = { render: (args) => <Controlled {...args} /> };

export const Matrix: Story = {
  render: (args) => (
    <Stack>
      <Controlled {...args} legend="Cards, 1 column" />
      <Controlled {...args} legend="Cards, 3 columns" columns={3} name="cols3" />
      <Controlled {...args} legend="List" layout="list" name="list" />
    </Stack>
  ),
};

export const States: Story = {
  render: (args) => (
    <Stack>
      <Controlled {...args} legend="Whole group disabled" disabled name="dis" />
      <Controlled {...args} legend="Nothing selected" value={undefined} name="none" />
    </Stack>
  ),
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    const dis = within(c.getByRole("group", { name: "Whole group disabled" }));
    for (const r of dis.getAllByRole("radio")) await expect(r).toBeDisabled();
    const none = within(c.getByRole("group", { name: "Nothing selected" }));
    for (const r of none.getAllByRole("radio")) await expect(r).not.toBeChecked();
  },
};

export const Keyboard: Story = {
  render: (args) => <Controlled {...args} />,
  play: async ({ canvasElement, args }) => {
    const c = within(canvasElement);
    await userEvent.tab();
    await expect(c.getByTestId("rg-instantid")).toHaveFocus();
    await userEvent.keyboard("{ArrowDown}");
    await expect(c.getByTestId("rg-prompt_only")).toBeChecked();
    await expect(args.onValueChange).toHaveBeenLastCalledWith("prompt_only");
    await expect(c.getByRole("radio", { name: /PuLID/ })).toBeDisabled();
  },
};
