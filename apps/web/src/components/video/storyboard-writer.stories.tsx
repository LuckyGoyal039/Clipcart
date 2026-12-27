import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { useState } from "react";
import { expect, fn, userEvent, within } from "storybook/test";
import { DEFAULT_STORY_STYLE } from "@/hooks/use-storyboard";
import { DEFAULT_VOICE } from "@/lib/voices";
import { posterUrl } from "./__fixtures__/videos";
import { STORY_PLACEHOLDER, StoryboardWriter, type StoryWriterValues } from "./storyboard-writer";

const characters = [
  { id: "11111111-1111-4111-8111-111111111111", name: "Ada", coverPhotoUrl: posterUrl },
  { id: "22222222-2222-4222-8222-222222222222", name: "Ben", coverPhotoUrl: null },
];

const start: StoryWriterValues = {
  characterId: characters[0].id,
  text: STORY_PLACEHOLDER,
  style: DEFAULT_STORY_STYLE,
  outfit: "",
  aspect: "landscape",
  script: "",
  voice: DEFAULT_VOICE,
};

type Args = {
  initial?: Partial<StoryWriterValues>;
  onMakeStoryboard: () => void;
  onUseExisting: () => void;
  blocked?: string | null;
  error?: string | null;
};

/** The writer is controlled: this keeps its values in state, as the page does. */
function Controlled({ initial, ...rest }: Args) {
  const [v, setV] = useState<StoryWriterValues>({ ...start, ...initial });
  return <StoryboardWriter characters={characters} values={v} onChange={(p) => setV((cur) => ({ ...cur, ...p }))} {...rest} />;
}

const meta = {
  title: "Video/StoryboardWriter",
  component: Controlled,
  args: { onMakeStoryboard: fn(), onUseExisting: fn() },
  decorators: [(S) => <div style={{ maxWidth: 768 }}><S /></div>],
} satisfies Meta<typeof Controlled>;
export default meta;
type Story = StoryObj<typeof meta>;

/** The sample story: two sequences with places, four scenes; Make storyboard asks for four images. */
export const Default: Story = {
  play: async ({ canvasElement, args }) => {
    const c = within(canvasElement);
    await expect(c.getByTestId("story-text-summary")).toHaveTextContent("2 sequences · 4 scenes · about 19 s");
    await expect(c.queryByTestId("story-text-problems")).toBeNull();
    const make = c.getByTestId("story-make-storyboard");
    await expect(make).toHaveTextContent("Make storyboard (4 images)");
    await userEvent.click(make);
    await expect(args.onMakeStoryboard).toHaveBeenCalledTimes(1);
  },
};

/** A misplaced "@" line and an empty place: listed by line number, and nothing can be made. */
export const Problems: Story = {
  args: { initial: { text: "@ a park\nshe walks\n@ too late\n\n@\nshe sits" } },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    const problems = c.getAllByTestId("story-text-problem");
    await expect(problems[0]).toHaveTextContent("Line 3: Put the @ place line first in its sequence (after a blank line).");
    await expect(c.getByTestId("story-text-problems")).toHaveTextContent("Line 5: Write a place after the @.");
    await expect(c.getByTestId("story-make-storyboard")).toBeDisabled();
    await expect(c.getByTestId("story-use-existing")).toBeDisabled();
  },
};

/** One line is not a story. */
export const TooShort: Story = {
  args: { initial: { text: "she waves" } },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(c.getByText("Write at least 2 scene lines.")).toBeInTheDocument();
    await expect(c.getByTestId("story-make-storyboard")).toBeDisabled();
  },
};

/** A voiceover much longer than four scenes: the warning, and the voice picker shows. */
export const SpeechTooLong: Story = {
  args: { initial: { script: "This voiceover goes on and on. ".repeat(20) } },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(c.getByTestId("story-speech-warning")).toHaveTextContent("4 scenes make about 19 s of video");
    await expect(c.getByTestId("story-script-count")).toHaveTextContent("620 / 2500");
    await expect(c.getByRole("group", { name: "Voice" })).toBeInTheDocument();
  },
};

/** The character has no accepted photo yet: keyframes are blocked, existing images still work. */
export const Blocked: Story = {
  args: { blocked: "Ada needs an accepted reference photo first." },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(c.getByTestId("story-blocked")).toHaveTextContent("Ada needs an accepted reference photo first.");
    await expect(c.getByTestId("story-make-storyboard")).toBeDisabled();
    await expect(c.getByTestId("story-use-existing")).toBeEnabled();
  },
};
