import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { expect, fn, userEvent, within } from "storybook/test";
import { posterUrl } from "./__fixtures__/videos";
import { StoryBuilder } from "./story-builder";
import type { StoryImageChoice } from "./story-image-picker";

const img = (n: number): StoryImageChoice => ({
  imageId: `${n}b8b8b8b-1111-4222-8333-444455556666`,
  generationId: `${n}a9a9a9a-1111-4222-8333-444455556666`,
  thumbnailUrl: posterUrl,
  label: `Image 1 of “scene ${n}”`,
});
const IMAGES = [img(1), img(2), img(3)];
const candidates = { items: IMAGES, loading: false, error: null, onRetry: fn(), hasMore: false, onLoadMore: fn(), onOpen: fn() };

const meta = {
  title: "Video/StoryBuilder",
  component: StoryBuilder,
  args: { images: candidates, onSubmit: fn() },
} satisfies Meta<typeof StoryBuilder>;
export default meta;
type Story = StoryObj<typeof meta>;

/** Two empty scenes: nothing to send yet, and a story never drops below two scenes. */
export const Empty: Story = {
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(c.getAllByTestId("story-scene")).toHaveLength(2);
    await expect(c.getByTestId("story-submit")).toBeDisabled();
    for (const b of c.getAllByTestId("story-scene-remove")) await expect(b).toBeDisabled();
    await expect(c.getByTestId("story-estimate")).toHaveTextContent("2 scenes · about 8 s");
  },
};

/** Filled in: the payload is exact; without a voiceover no script or voice is sent. */
export const Filled: Story = {
  args: {
    defaults: {
      scenes: [
        { image: IMAGES[0], motion: "she opens her eyes", camera: "dolly_in" },
        { image: IMAGES[1], motion: "walking to the park", camera: "auto" },
      ],
    },
    onSubmit: fn(),
  },
  play: async ({ canvasElement, args }) => {
    const c = within(canvasElement);
    await userEvent.click(c.getByTestId("story-submit"));
    await expect(args.onSubmit).toHaveBeenCalledWith({
      scenes: [
        { imageId: IMAGES[0].imageId, motion: "she opens her eyes", camera: "dolly_in" },
        { imageId: IMAGES[1].imageId, motion: "walking to the park", camera: "auto" },
      ],
      aspect: "source",
    });
  },
};

/** Six scenes with a voiceover: Add scene is off, the voice picker shows, the estimate is 22 s. */
export const SixScenesWithVoiceover: Story = {
  args: {
    defaults: {
      scenes: [0, 1, 2, 0, 1, 2].map((i) => ({ image: IMAGES[i], motion: `scene ${i + 1} moves`, camera: "auto" as const })),
      script: "Ada wakes early, walks to the park and watches the sun come up.",
    },
  },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(c.getByTestId("story-add-scene")).toBeDisabled();
    await expect(c.getByTestId("talk-voice")).toBeInTheDocument();
    await expect(c.getByTestId("story-estimate")).toHaveTextContent("6 scenes · about 22 s");
  },
};

export const ApiError: Story = {
  args: { error: "You can have 2 videos queued or running at once. (USER_QUEUE_LIMIT)" },
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByTestId("story-error")).toHaveTextContent("2 videos queued");
  },
};

/** The same form in the dark theme (every story also runs in dark through the toolbar). */
export const Dark: Story = { globals: { theme: "dark" } };
