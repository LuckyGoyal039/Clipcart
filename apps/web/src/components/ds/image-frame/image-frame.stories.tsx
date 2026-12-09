import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { expect, within } from "storybook/test";
import { Badge } from "../badge/badge";
import { ScoreBadge } from "../score/score";
import { samplePhoto } from "../_story/helpers";
import { ImageFrame } from "./image-frame";

const meta = {
  title: "Display/ImageFrame",
  component: ImageFrame,
  args: { src: samplePhoto(0), alt: "Ana in Tokyo at night", className: "w-64", reveal: true },
} satisfies Meta<typeof ImageFrame>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Playground: Story = {
  args: {
    topLeft: <Badge tone="ok" dot>Done</Badge>,
    bottomLeft: <ScoreBadge value={0.58} label="Strong match" tone="strong" overlay size="sm" />,
  },
};

export const Matrix: Story = {
  render: (args) => (
    <div className="flex flex-wrap items-start gap-4">
      {(["square", "portrait", "landscape", "wide"] as const).map((a, i) => (
        <ImageFrame key={a} {...args} aspect={a} src={samplePhoto(i)} alt={`${a} sample`} className="w-40" />
      ))}
      <ImageFrame {...args} ratio={{ width: 832, height: 1216 }} alt="832 by 1216 sample" className="w-32" />
    </div>
  ),
};

export const States: Story = {
  render: (args) => (
    <div className="flex flex-wrap gap-4">
      <ImageFrame {...args} state="loading" alt="" className="w-40" testId="frame-loading" />
      <ImageFrame {...args} state="error" alt="" className="w-40" testId="frame-error" />
      <ImageFrame {...args} state="empty" alt="" className="w-40" />
      <ImageFrame {...args} src={null} alt="" className="w-40" testId="frame-nosrc" />
    </div>
  ),
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(c.getByTestId("frame-loading")).toHaveAttribute("aria-busy", "true");
    await expect(within(c.getByTestId("frame-error")).getByRole("img", { name: "Image failed to load" })).toBeInTheDocument();
    await expect(c.getByTestId("frame-nosrc").querySelector("img")).toBeNull();
  },
};

/** `imgProps` reach the <img>: an onLoad gate (show the score only once the photo is there) and data-* hooks. */
export const ImgProps: Story = {
  args: { slotProps: { img: { "data-testid": "frame-img" } }, imgProps: { "data-position": 3, loading: "lazy" } as never },
  play: async ({ canvasElement }) => {
    const img = within(canvasElement).getByTestId("frame-img");
    await expect(img).toHaveAttribute("data-position", "3");
    await expect(img).toHaveAttribute("loading", "lazy");
  },
};
