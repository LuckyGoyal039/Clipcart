import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { expect, within } from "storybook/test";
import { Row } from "../_story/helpers";
import { Skeleton, SkeletonCard, SkeletonText } from "./skeleton";

const meta = { title: "Feedback/Skeleton", component: Skeleton, args: { className: "h-10 w-48" } } satisfies Meta<typeof Skeleton>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Playground: Story = {};

export const Presets: Story = {
  render: () => (
    <div aria-busy="true" aria-label="Loading gallery" role="region" className="space-y-6">
      <Row>
        <Skeleton shape="circle" className="w-10" />
        <SkeletonText className="w-64" />
      </Row>
      <div className="grid w-full max-w-2xl grid-cols-3 gap-3">
        <SkeletonCard testId="sk-card" />
        <SkeletonCard />
        <SkeletonCard />
      </div>
    </div>
  ),
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByTestId("sk-card")).toHaveAttribute("aria-hidden", "true");
    await expect(within(canvasElement).getByRole("region", { name: "Loading gallery" })).toHaveAttribute("aria-busy", "true");
  },
};
