import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { expect, fn, userEvent, within } from "storybook/test";
import { NOW, failedVideo, queuedVideo, sampleVideo } from "./__fixtures__/videos";
import { VideoDetail, VideoLoadError } from "./video-detail";

const meta = {
  title: "Video/VideoDetail",
  component: VideoDetail,
  args: { video: sampleVideo(), now: NOW, onDelete: fn(), onCancel: fn(), onExpired: fn() },
} satisfies Meta<typeof VideoDetail>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Done: Story = {
  play: async ({ canvasElement, args }) => {
    const c = within(canvasElement);
    await expect(c.getByTestId("video-detail")).toHaveAttribute("data-status", "succeeded");
    await expect(c.getByTestId("video-player")).toBeInTheDocument();
    await expect(c.getByTestId("video-download")).toHaveAttribute("href", `/api/v1/videos/${sampleVideo().id}/download`);
    await expect(c.getByTestId("video-source")).toHaveAttribute("href", `/generations/${sampleVideo().source.generationId}`);
    await expect(c.getByText("kenburns@1")).toBeInTheDocument();
    await expect(c.getByText("320×180")).toBeInTheDocument();
    await expect(c.getByText("793 KB")).toBeInTheDocument();
    await userEvent.click(c.getByTestId("video-delete"));
    const dialog = await within(document.body).findByRole("alertdialog");
    await expect(dialog).toHaveTextContent("Delete this video?");
    await userEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
    await expect(args.onDelete).toHaveBeenCalledTimes(1);
  },
};

export const Queued: Story = {
  args: { video: queuedVideo(), onCancel: fn() },
  play: async ({ canvasElement, args }) => {
    const c = within(canvasElement);
    await expect(c.queryByTestId("video-player")).toBeNull();
    await expect(c.queryByTestId("video-download")).toBeNull();
    await expect(c.queryByTestId("video-delete")).toBeNull();
    await userEvent.click(c.getByTestId("video-cancel"));
    await expect(args.onCancel).toHaveBeenCalledTimes(1);
  },
};

export const Failed: Story = {
  args: { video: failedVideo() },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    const err = c.getByTestId("video-error");
    await expect(err).toHaveTextContent("The source image was deleted before the video started.");
    await expect(c.getByTestId("video-error-code")).toHaveTextContent("SOURCE_MISSING");
    await expect(c.getByTestId("video-delete")).toBeInTheDocument();
  },
};

export const FromAPhotoWithTheSourceGone: Story = {
  args: { video: sampleVideo({ source: { kind: "character_photo", generationId: null, imageId: null, photoId: null, thumbnailUrl: null } }) },
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByTestId("video-source")).toHaveAttribute("href", `/characters/${sampleVideo().characterId}`);
  },
};

export const LoadError: Story = {
  render: () => <VideoLoadError message="Network error. Check your connection." onRetry={fn()} />,
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByTestId("video-load-error")).toHaveTextContent("Network error");
  },
};
