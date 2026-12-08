import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { expect, within } from "storybook/test";
import { GENERATION_STATUS, type GenerationStatusKey } from "@/lib/ui-config/generation-status";
import { Row } from "../_story/helpers";
import { StatusBadge } from "./status-badge";

const meta = {
  title: "Display/StatusBadge",
  component: StatusBadge<GenerationStatusKey>,
  args: { status: "running", config: GENERATION_STATUS },
  argTypes: { status: { control: "select", options: Object.keys(GENERATION_STATUS) } },
} satisfies Meta<typeof StatusBadge<GenerationStatusKey>>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Playground: Story = { args: { testId: "status" } };

export const Matrix: Story = {
  render: () => (
    <Row>
      {(Object.keys(GENERATION_STATUS) as GenerationStatusKey[]).map((s) => (
        <StatusBadge key={s} status={s} config={GENERATION_STATUS} testId={`status-${s}`} />
      ))}
    </Row>
  ),
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(c.getByTestId("status-succeeded")).toHaveTextContent("Done");
    await expect(c.getByTestId("status-failed")).toHaveAttribute("data-status", "failed");
    // "spin" statuses spin their icon; the others do not.
    await expect(c.getByTestId("status-running").querySelector("svg")).toHaveClass("animate-spin");
    await expect(c.getByTestId("status-queued").querySelector("svg")).not.toHaveClass("animate-spin");
  },
};
