import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { expect, within } from "storybook/test";
import { MediaGrid } from "@/components/ds/media-grid/media-grid";
import { failedVideo, queuedVideo, sampleVideo, scriptVideo, storyVideo, talkingVideo } from "./__fixtures__/videos";
import { VideoTile } from "./video-tile";

const LONG_PROMPT =
  "a very long prompt about a slow cinematic push in on a smiling face in warm evening light with soft bokeh and gentle wind in the hair, and then some more words so it cannot fit";

const meta = {
  title: "Video/VideoTile",
  component: VideoTile,
  args: { video: sampleVideo({ durationS: 5 }) },
  decorators: [(S) => <MediaGrid columns={4}><S /></MediaGrid>],
} satisfies Meta<typeof VideoTile>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Done: Story = {
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    const item = c.getByTestId("video-item");
    await expect(item).toHaveAttribute("data-status", "succeeded");
    await expect(c.getByTestId("video-duration")).toHaveTextContent("5s");
    await expect(c.getByTestId("video-play-icon")).toHaveAttribute("aria-hidden", "true");
    await expect(c.getByRole("link", { name: /a slow cinematic push in on a smiling face/ })).toHaveAttribute("href", `/videos/${sampleVideo().id}`);
    await expect(item.querySelector("video")).toBeNull(); // grids show the poster thumb only (egress)
  },
};

export const Queued: Story = {
  args: { video: queuedVideo() },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(c.getByTestId("video-item")).toHaveAttribute("data-status", "queued");
    await expect(c.getByTestId("video-item").querySelector("[aria-busy='true']")).not.toBeNull();
    await expect(c.getByText("Queued")).toBeInTheDocument();
    await expect(c.queryByTestId("video-play-icon")).toBeNull();
  },
};

export const Failed: Story = {
  args: { video: failedVideo() },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(c.getByRole("img", { name: "Video failed" })).toBeInTheDocument();
    await expect(c.getByText("Failed")).toBeInTheDocument();
  },
};

export const LongPrompt: Story = {
  args: { video: sampleVideo({ prompt: LONG_PROMPT }) },
  play: async ({ canvasElement }) => {
    const p = within(canvasElement).getByTestId("video-prompt");
    await expect(p).toHaveClass("truncate");
    await expect(p.scrollWidth).toBeGreaterThan(p.clientWidth);
    await expect(p).toHaveAttribute("title", LONG_PROMPT);
  },
};

export const Grid: Story = {
  render: () => (
    <>
      <VideoTile video={sampleVideo({ id: "a1" })} />
      <VideoTile video={queuedVideo({ id: "a2" })} />
      <VideoTile video={failedVideo({ id: "a3" })} />
      <VideoTile video={sampleVideo({ id: "a4", status: "canceled", video: null })} />
    </>
  ),
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getAllByTestId("video-item")).toHaveLength(4);
  },
};

/** Talking (V4): a decorative badge, the script with dir="auto", and a spoken "Talking video" prefix. */
export const Talking: Story = {
  args: { video: talkingVideo() },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(c.getByTestId("video-talking-badge")).toHaveAttribute("aria-hidden", "true");
    await expect(c.getByTestId("video-prompt")).toHaveAttribute("dir", "auto");
    await expect(c.getByText("Talking video:")).toHaveClass("sr-only");
    await expect(c.getByTestId("video-duration")).toHaveTextContent("4s");
  },
};

/** While queued, a talking length is the estimate: "~". */
export const TalkingQueuedEstimate: Story = {
  args: { video: talkingVideo({ status: "queued", stage: "queued", progress: 0, video: null, durationS: 9 }) },
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByTestId("video-duration")).toHaveTextContent("~9s");
  },
};

/** A right-to-left script lays out right-to-left. */
export const RtlPrompt: Story = {
  args: { video: sampleVideo({ prompt: "\u05e9\u05dc\u05d5\u05dd \u05e2\u05d5\u05dc\u05dd" }) },
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByTestId("video-prompt")).toHaveAttribute("dir", "auto");
  },
};

/** A story: the Story badge and a spoken "Story" prefix; with no voiceover the first scene's motion is the caption. */
export const StoryTile: Story = {
  args: { video: storyVideo({ prompt: "" }) },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(c.getByTestId("video-story-badge")).toHaveTextContent("Story");
    await expect(c.getByTestId("video-prompt")).toHaveTextContent("she opens her eyes and smiles");
  },
};

/** A video from a written story: the Story badge, no character name, and the story cut to one short line. */
export const ScriptTile: Story = {
  args: { video: scriptVideo({ prompt: "ANNA: Hello.\n".repeat(400) }) },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(c.getByTestId("video-story-badge")).toHaveTextContent("Story");
    const p = c.getByTestId("video-prompt");
    await expect((p.getAttribute("title") ?? "").length).toBeLessThanOrEqual(121);
    await expect(p.textContent).not.toContain("\n");
    await expect(c.getByText(/Story video ·/)).toBeInTheDocument();
  },
};
