import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { expect, within } from "storybook/test";
import { ImageFrame } from "../image-frame/image-frame";
import { samplePhoto } from "../_story/helpers";
import { MediaGrid } from "./media-grid";

const items = (n: number) =>
  Array.from({ length: n }, (_, i) => (
    <li key={i}>
      <ImageFrame src={samplePhoto(i, 256, 256)} alt={`Generated image ${i + 1}`} />
    </li>
  ));

const meta = { title: "Display/MediaGrid", component: MediaGrid, args: { columns: 4, children: items(8) } } satisfies Meta<typeof MediaGrid>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Playground: Story = { args: { testId: "grid" } };

export const Matrix: Story = {
  render: () => (
    <div className="space-y-8">
      {([2, 3, 4, 6] as const).map((c) => (
        <MediaGrid key={c} columns={c} gap="sm" aria-label={`${c} columns`}>
          {items(c)}
        </MediaGrid>
      ))}
    </div>
  ),
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByRole("list", { name: "3 columns" }).children).toHaveLength(3);
  },
};
