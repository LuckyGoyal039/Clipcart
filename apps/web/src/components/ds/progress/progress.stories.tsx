import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { expect, within } from "storybook/test";
import { Stack } from "../_story/helpers";
import { Progress } from "./progress";

const meta = { title: "Feedback/Progress", component: Progress, args: { label: "Generating", value: 40, caption: "Step 3 of 4 · 12 s" } } satisfies Meta<typeof Progress>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Playground: Story = { args: { showLabel: true } };

export const Matrix: Story = {
  render: () => (
    <Stack>
      {(["accent", "ok", "warn", "bad", "info"] as const).map((t, i) => (
        <Progress key={t} tone={t} label={`${t} progress`} value={20 * (i + 1)} size="md" showLabel />
      ))}
      <Progress label="Indeterminate" testId="indeterminate" />
      <Progress label="Over max" value={140} testId="over" />
      <Progress label="Below zero" value={-5} testId="under" size="xs" />
    </Stack>
  ),
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    // testId sits on the root; the bar inside is the role=progressbar element.
    const bar = (id: string) => within(c.getByTestId(id)).getByRole("progressbar");
    await expect(bar("indeterminate")).not.toHaveAttribute("aria-valuenow");
    await expect(bar("over")).toHaveAttribute("aria-valuenow", "100");
    await expect(bar("under")).toHaveAttribute("aria-valuenow", "0");
    await expect(c.getByRole("progressbar", { name: "ok progress" })).toHaveAttribute("aria-valuenow", "40");
  },
};
