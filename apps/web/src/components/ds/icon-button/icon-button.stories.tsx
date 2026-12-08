import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { Copy, MoreHorizontal, Trash2 } from "lucide-react";
import { expect, fn, userEvent, within } from "storybook/test";
import { Row, Stack } from "../_story/helpers";
import { IconButton } from "./icon-button";

const meta = {
  title: "Actions/IconButton",
  component: IconButton,
  args: { icon: Copy, label: "Copy prompt", onClick: fn() },
} satisfies Meta<typeof IconButton>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Playground: Story = {};

export const Matrix: Story = {
  render: (args) => (
    <Stack>
      {(["ghost", "secondary", "outline", "primary", "danger"] as const).map((v) => (
        <Row key={v} label={v}>
          {(["sm", "md", "lg"] as const).map((s) => (
            <IconButton key={s} {...args} variant={v} size={s} label={`${v} ${s}`} />
          ))}
        </Row>
      ))}
    </Stack>
  ),
};

export const States: Story = {
  render: (args) => (
    <Row>
      <IconButton {...args} icon={Trash2} label="Delete" disabled />
      <IconButton {...args} icon={MoreHorizontal} label="More actions" loading testId="busy" />
    </Row>
  ),
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(c.getByRole("button", { name: "Delete" })).toBeDisabled();
    await expect(c.getByTestId("busy")).toHaveAttribute("aria-busy", "true");
    await expect(c.getByTestId("busy")).toHaveAccessibleName("More actions");
  },
};

export const Keyboard: Story = {
  play: async ({ canvasElement, args }) => {
    const b = within(canvasElement).getByRole("button", { name: "Copy prompt" });
    await expect(b).toHaveAttribute("title", "Copy prompt");
    await userEvent.tab();
    await expect(b).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    await expect(args.onClick).toHaveBeenCalledTimes(1);
  },
};
