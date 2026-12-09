import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { expect, within } from "storybook/test";
import { Stack } from "../_story/helpers";
import { Divider } from "./divider";

const meta = { title: "Display/Divider", component: Divider } satisfies Meta<typeof Divider>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Playground: Story = {};

export const Matrix: Story = {
  render: () => (
    <Stack>
      <Divider />
      <Divider label="or" />
      <Divider decorative={false} testId="sep" />
      <div className="flex h-10 items-center gap-3 text-body">
        Left <Divider orientation="vertical" /> Right
      </div>
    </Stack>
  ),
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByRole("separator")).toBe(within(canvasElement).getByTestId("sep"));
  },
};
