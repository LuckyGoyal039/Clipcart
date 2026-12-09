import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { expect, fn, userEvent, waitFor, within } from "storybook/test";
import { clipUrl, posterUrl } from "./__fixtures__/videos";
import { VideoPlayer } from "./video-player";

// No playback assertions: Playwright's bundled Chromium has no H.264 (the videos-ui e2e project plays in Edge).
const onExpired = fn();
const meta = {
  title: "Video/VideoPlayer",
  component: VideoPlayer,
  args: { url: clipUrl, poster: posterUrl, width: 320, height: 180, label: "a slow cinematic push in", onExpired },
  decorators: [(S) => <div style={{ maxWidth: 640 }}><S /></div>],
} satisfies Meta<typeof VideoPlayer>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Playground: Story = {
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    const v = c.getByTestId("video-player") as HTMLVideoElement;
    await expect(v).toHaveAttribute("poster", posterUrl);
    await expect(v).toHaveAttribute("src", clipUrl);
    await expect(v).toHaveAttribute("preload", "metadata");
    await expect(v.controls).toBe(true);
    await expect(v.autoplay).toBe(false);
    await expect(v).not.toHaveAttribute("crossorigin");
    await expect(v).toHaveAccessibleName("a slow cinematic push in");
    // the aspect box follows width/height
    await expect(v.parentElement!.style.aspectRatio).toBe("320 / 180");
  },
};

export const KeyboardFocus: Story = {
  play: async ({ canvasElement }) => {
    const v = within(canvasElement).getByTestId("video-player") as HTMLVideoElement;
    await waitFor(() => expect(v.readyState).toBeGreaterThanOrEqual(1)); // metadata loaded: the controls are live
    await userEvent.tab();
    await expect(v).toHaveFocus();
  },
};

/** A broken (or expired) URL: the error state and its Retry, which asks the page for a fresh URL. */
export const ExpiredUrl: Story = {
  args: { onExpired: fn() },
  play: async ({ canvasElement, args }) => {
    const c = within(canvasElement);
    c.getByTestId("video-player").dispatchEvent(new Event("error"));
    const err = await c.findByTestId("video-error");
    await expect(err).toHaveTextContent("The video could not be played");
    await userEvent.click(c.getByTestId("video-retry"));
    await expect(args.onExpired).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(c.getByTestId("video-player")).toBeInTheDocument());
  },
};

export const UnknownSize: Story = {
  args: { width: null, height: null, poster: null },
  play: async ({ canvasElement }) => {
    const v = within(canvasElement).getByTestId("video-player");
    await expect(v.parentElement!.style.aspectRatio).toBe("16 / 9");
    await expect(v).not.toHaveAttribute("poster");
  },
};
