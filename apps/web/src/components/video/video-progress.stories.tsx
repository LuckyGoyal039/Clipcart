import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { expect, fn, userEvent, within } from "storybook/test";
import { stagesFor } from "@/lib/video-types";
import { NOW } from "./__fixtures__/videos";
import { QUEUED_HINT, TALKING_QUEUED_HINT, VideoProgress } from "./video-progress";

const onCancel = fn();
const meta = {
  title: "Video/VideoProgress",
  component: VideoProgress,
  args: { status: "running", stage: "rendering", progress: 47, queuePosition: null, createdAt: new Date(NOW - 75_000).toISOString(), now: NOW },
  decorators: [(S) => <div style={{ maxWidth: 720 }}><S /></div>],
} satisfies Meta<typeof VideoProgress>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Rendering: Story = {
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(c.getByRole("progressbar", { name: "Video progress" })).toHaveAttribute("aria-valuenow", "47");
    await expect(c.getByTestId("video-progress-bar")).toHaveTextContent("47% · 1m 15s");
    await expect(c.getByTestId("video-step-rendering")).toHaveAttribute("aria-current", "step");
    await expect(c.getByTestId("video-step-preparing")).toHaveAttribute("data-state", "done");
    await expect(c.getByTestId("video-step-uploading")).toHaveAttribute("data-state", "todo");
    await expect(c.queryByTestId("video-cancel")).toBeNull();
  },
};

export const Queued: Story = {
  args: { status: "queued", stage: "queued", progress: 0, queuePosition: 3, onCancel, createdAt: new Date(NOW - 9_000).toISOString() },
  play: async ({ canvasElement, args }) => {
    const c = within(canvasElement);
    await expect(c.getByTestId("video-progress")).toHaveAttribute("data-status", "queued");
    await expect(c.getByText(/Position 3 in the queue · waiting 9s/)).toBeInTheDocument();
    await expect(c.getByRole("progressbar")).not.toHaveAttribute("aria-valuenow");
    await expect(c.getByText(QUEUED_HINT)).toBeInTheDocument();
    await userEvent.click(c.getByTestId("video-cancel"));
    await expect(args.onCancel).toHaveBeenCalledTimes(1);
  },
};

/** Each stage lights the matching step (and only that one is aria-current). */
export const EveryStage: Story = {
  render: (args) => (
    <div className="space-y-8">
      {stagesFor("animate").map((s) => (
        <div key={s} data-testid={`row-${s}`}>
          <VideoProgress {...args} stage={s} status={s === "queued" ? "queued" : "running"} />
        </div>
      ))}
    </div>
  ),
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    for (const s of stagesFor("animate")) {
      const row = within(c.getByTestId(`row-${s}`));
      if (s === "done") {
        await expect(row.getByTestId("video-step-done")).toHaveAttribute("data-state", "done");
      } else {
        await expect(row.getByTestId(`video-step-${s}`)).toHaveAttribute("aria-current", "step");
      }
    }
  },
};

/** Talking (V4): the "Making the voice" step sits after Preparing; animate has no such step. */
export const TalkingSpeaking: Story = {
  args: { kind: "talking", stage: "speaking", progress: 9 },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    const step = c.getByTestId("video-step-speaking");
    await expect(step).toHaveTextContent("Making the voice");
    await expect(step).toHaveAttribute("aria-current", "step");
    await expect(c.getByTestId("video-step-preparing")).toHaveAttribute("data-state", "done");
    await expect(c.getByTestId("video-step-rendering")).toHaveAttribute("data-state", "todo");
  },
};

export const AnimateHasNoVoiceStep: Story = {
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).queryByTestId("video-step-speaking")).toBeNull();
  },
};

export const TalkingQueued: Story = {
  args: { kind: "talking", status: "queued", stage: "queued", progress: 0, queuePosition: 1, onCancel },
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByText(TALKING_QUEUED_HINT)).toBeInTheDocument();
  },
};

/** Running spins the status icon; under prefers-reduced-motion nothing moves. */
export const Motion: Story = {
  tags: ["motion"],
  play: async ({ canvasElement }) => {
    const icon = within(canvasElement).getByTestId("video-status").querySelector("svg")!;
    const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
    await expect(getComputedStyle(icon).animationName).toBe(reduced ? "none" : "spin");
  },
};

export const Canceling: Story = {
  args: { status: "queued", stage: "queued", progress: 0, queuePosition: 1, onCancel: fn(), canceling: true },
  play: async ({ canvasElement, args }) => {
    const b = within(canvasElement).getByTestId("video-cancel");
    await expect(b).toHaveAttribute("aria-busy", "true");
    await userEvent.click(b, { pointerEventsCheck: 0 });
    await expect(args.onCancel).not.toHaveBeenCalled();
  },
};

/** A long story rendering: "Scene k of n" comes from the live coherency report (scenes done + 1), not the bar. */
export const StoryScene: Story = {
  args: { kind: "story", stage: "rendering", progress: 30, sceneCount: 36, scenesDone: 11 },
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByTestId("video-story-scene-note")).toHaveTextContent("Scene 12 of 36");
  },
};
