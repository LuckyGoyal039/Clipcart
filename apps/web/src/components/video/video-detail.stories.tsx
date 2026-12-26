import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { expect, fn, userEvent, within } from "storybook/test";
import { NOW, coherencyScene, endFrameVideo, failedVideo, queuedVideo, sampleVideo, scriptVideo, storyCoherency, storyVideo, talkingVideo } from "./__fixtures__/videos";
import { VideoDetail } from "./video-detail";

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
    await expect(c.getByTitle("kenburns@1")).toBeInTheDocument();
    await expect(c.getByTitle("320×180")).toBeInTheDocument();
    await expect(c.getByTitle("793 KB")).toBeInTheDocument();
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

export const EndFrame: Story = {
  args: { video: endFrameVideo() },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(c.getByTestId("video-camera")).toHaveTextContent("3 s · Dolly in");
    await expect(c.getByTitle("Dolly in")).toBeInTheDocument();
    await expect(c.getByTitle("70 · Medium")).toBeInTheDocument();
    await expect(c.getByTitle("Generated image")).toBeInTheDocument();
    const end = c.getByTestId("video-end-frame");
    await expect(end).toHaveAttribute("data-state", "ready");
    await expect(within(end).getByRole("link")).toHaveAttribute("href", "/generations/7a7a7a7a-1111-4222-8333-444455556666");
    await expect(within(end).getByRole("img", { name: "End frame" })).toBeInTheDocument();
  },
};

export const EndFrameDeleted: Story = {
  args: { video: endFrameVideo({}, true) },
  play: async ({ canvasElement }) => {
    const end = within(canvasElement).getByTestId("video-end-frame");
    await expect(end).toHaveAttribute("data-state", "deleted");
    await expect(end).toHaveTextContent("End frame deleted");
    await expect(within(end).queryByRole("link")).toBeNull();
    await expect(within(canvasElement).getByTitle("Deleted")).toBeInTheDocument();
  },
};

export const StaticHasNoIntensity: Story = {
  args: { video: sampleVideo({ camera: "static", motion: "auto" }) },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(c.getByTestId("video-camera")).toHaveTextContent("3 s · Static");
    await expect(c.queryByTestId("video-end-frame")).toBeNull();
    await expect(c.getByTitle("None")).toBeInTheDocument();
  },
};

/** Talking (V4): the transcript, the voice rows, a short accessible name for the player and no motion. */
export const TalkingDone: Story = {
  args: { video: talkingVideo() },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    const t = c.getByTestId("video-transcript");
    await expect(t).toHaveTextContent("Hi! I'm Ada. Thanks for stopping by.");
    await expect(t).toHaveAttribute("dir", "auto");
    await expect(c.getByTestId("video-kind-badge")).toHaveTextContent("Talking");
    const player = c.getByTestId("video-player");
    await expect(player).toHaveAccessibleName("Talking video");
    await expect(player).toHaveAttribute("aria-describedby", t.id);
    await expect(player).not.toHaveAttribute("muted");
    await expect(c.getByText("Voice")).toBeInTheDocument();
    await expect(c.getByTitle("Female")).toBeInTheDocument();
    await expect(c.getByTitle("3.4 s")).toBeInTheDocument();
    await expect(c.getByTitle("tones@1")).toBeInTheDocument();
    await expect(c.queryByText("Motion")).toBeNull();
    await expect(c.queryByText("Camera")).toBeNull(); // V3's camera rows are for animate videos only
    await expect(c.queryByText(/· Auto/)).toBeNull();
  },
};

export const TalkingQueuedSpeaking: Story = {
  args: { video: talkingVideo({ status: "running", stage: "speaking", progress: 8, video: null, completedAt: null }) },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(c.getByTestId("video-step-speaking")).toHaveAttribute("aria-current", "step");
    await expect(c.getByTestId("video-transcript")).toBeInTheDocument();
    await expect(c.queryByTestId("video-player")).toBeNull();
  },
};

export const TalkingFailedNoSpeech: Story = {
  args: {
    video: talkingVideo({
      status: "failed",
      stage: "speaking",
      video: null,
      error: { code: "NO_SPEECH", message: "The voice could not read this script. Use words in English.", retryable: false },
    }),
  },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(c.getByTestId("video-error")).toHaveTextContent("Use words in English.");
    await expect(c.getByTestId("video-error-code")).toHaveTextContent("NO_SPEECH");
  },
};

/** Markup in a script is shown as text: no element is made from it. */
export const TalkingMarkupIsText: Story = {
  args: { video: talkingVideo({ prompt: "<b>hi</b><img src=x onerror=alert(1)>" }) },
  play: async ({ canvasElement }) => {
    const t = within(canvasElement).getByTestId("video-transcript");
    await expect(t).toHaveTextContent("<b>hi</b><img src=x onerror=alert(1)>");
    await expect(t.querySelector("b, img")).toBeNull();
  },
};

/** A story: its scenes in order (a deleted one says so), the voiceover and the scene count. */
export const StoryVideo: Story = {
  args: { video: storyVideo() },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(c.getByTestId("video-kind-badge")).toHaveTextContent("Story");
    await expect(c.getAllByTestId("video-story-scene")).toHaveLength(3);
    await expect(c.getAllByTestId("video-story-scene")[2]).toHaveAttribute("data-state", "deleted");
    await expect(c.getByTestId("video-transcript")).toHaveTextContent("Ada wakes early");
  },
};

/** A finished story's coherency card: the score and its band, identity, weak and fallback counts. */
export const StoryCoherencyCard: Story = {
  args: { video: storyVideo() },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(c.getByTestId("story-coherency")).toHaveAttribute("data-band", "Good");
    await expect(c.getByTestId("story-coherency-score")).toHaveTextContent("82");
    await expect(c.getByTestId("story-coherency-counts")).toHaveTextContent("1 weak · 1 fallback");
  },
};

/** A story rendering its second scene: "Scene 2 of 3" (1 scene checked so far) and that scene highlighted. */
export const StoryRendering: Story = {
  args: {
    video: storyVideo({
      status: "running",
      stage: "rendering",
      progress: 40,
      video: null,
      completedAt: null,
      story: { ...storyVideo().story!, coherency: storyCoherency({ score: null, weak: 0, scenes: [coherencyScene()] }) },
    }),
  },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(c.getByTestId("video-story-scene-note")).toHaveTextContent("Scene 2 of 3");
    await expect(c.getAllByTestId("video-story-scene")[1]).toHaveAttribute("aria-current", "step");
    // No score while it renders: the coherency card waits for the end.
    await expect(c.queryByTestId("story-coherency")).toBeNull();
  },
};

/** A video from a written story: no character link or Source button, the story in its own scroll box, the cast chips,
 * the score and "Story cut at line 214 (12-minute limit)". */
export const ScriptDone: Story = {
  args: { video: scriptVideo() },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(c.getByTestId("video-kind-badge")).toHaveTextContent("Story");
    await expect(c.getByTestId("video-script-length")).toHaveTextContent("144 scenes · 12 min");
    await expect(c.getByTestId("video-script-text")).toHaveTextContent("ANNA: You're late again.");
    await expect(c.queryByTestId("video-source")).toBeNull();
    await expect(c.getAllByTestId("script-cast-chip")).toHaveLength(2);
    await expect(c.getByTestId("script-cut-note")).toHaveTextContent("Story cut at line 214 (12-minute limit)");
    await expect(c.getByTestId("script-score")).toHaveAttribute("data-band", "Fair");
    await expect(c.queryByTestId("script-counters")).toBeNull();
  },
};

/** While the pictures and voices are made: one "Preparing" step with the Pictures / Voices / Scenes counters. */
export const ScriptPreparing: Story = {
  args: {
    video: scriptVideo({
      status: "running",
      stage: "preparing",
      progress: 14,
      video: null,
      completedAt: null,
      script: {
        ...scriptVideo().script!,
        cut: null,
        pictures: { done: 12, total: 36 },
        voices: { done: 30, total: 144 },
        scenesDone: { done: 0, total: 144 },
        lipsync: { synced: 0, plain: 0, none: 0 },
        score: null,
        weak: 0,
      },
    }),
  },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(c.getByTestId("video-step-preparing")).toHaveAttribute("aria-current", "step");
    await expect(c.queryByTestId("video-step-speaking")).toBeNull();
    await expect(c.getByTestId("script-count-pictures")).toHaveTextContent("12 / 36");
    await expect(c.getByTestId("script-count-voices")).toHaveTextContent("30 / 144");
    await expect(c.getByTestId("script-count-scenes")).toHaveTextContent("0 / 144");
    await expect(c.queryByTestId("script-cut-note")).toBeNull();
  },
};
