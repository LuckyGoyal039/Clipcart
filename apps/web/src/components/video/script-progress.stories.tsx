import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { expect, within } from "storybook/test";
import { posterUrl } from "./__fixtures__/videos";
import { ScriptProgress } from "./script-progress";

const cast = [
  { name: "Anna", voiceLabel: "Female 2", thumbnailUrl: posterUrl, characterId: null },
  { name: "Ben", voiceLabel: "British male", thumbnailUrl: null, characterId: "c0ffee00-1111-4222-8333-444455556666" },
];

const meta = {
  title: "Video/ScriptProgress",
  component: ScriptProgress,
  args: {
    active: true,
    pictures: { done: 3, total: 7 },
    voices: { done: 12, total: 12 },
    scenes: { done: 0, total: 14 },
    cast,
    narrator: "Narrator",
    cut: null,
  },
  decorators: [(S) => <div style={{ maxWidth: 400 }}><S /></div>],
} satisfies Meta<typeof ScriptProgress>;
export default meta;
type Story = StoryObj<typeof meta>;

/** While it is made: the three counters, a chip per character (a character's chip links to it) and the narrator. */
export const Preparing: Story = {
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(c.getByTestId("script-count-pictures")).toHaveTextContent("3 / 7");
    await expect(c.getByTestId("script-count-voices")).toHaveAttribute("data-done", "true");
    await expect(c.getByTestId("script-count-scenes")).toHaveTextContent("0 / 14");
    await expect(c.getAllByTestId("script-cast-chip")).toHaveLength(2);
    await expect(c.getByRole("link", { name: /Ben/ })).toHaveAttribute("href", "/characters/c0ffee00-1111-4222-8333-444455556666");
    await expect(c.getByTestId("script-cast-chip-narrator")).toHaveTextContent("Narrator");
    await expect(c.queryByTestId("script-cut-note")).toBeNull();
  },
};

/** Not started yet: dashes, not "0 / 0". */
export const Queued: Story = {
  args: { pictures: null, voices: null, scenes: { done: 0, total: 14 } },
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByTestId("script-count-pictures")).toHaveTextContent("–");
  },
};

/** A finished story that was too long: no counters, the cast and the cut note. */
export const DoneAndCut: Story = {
  args: { active: false, narrator: null, cut: { line: 214, lines: 380 } },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(c.queryByTestId("script-counters")).toBeNull();
    await expect(c.getByTestId("script-cut-note")).toHaveTextContent("Story cut at line 214 (12-minute limit)");
  },
};

/** Finished and scored: the band, the weak scenes and how many scenes got moving lips. */
export const Scored: Story = {
  args: { active: false, score: 84, weak: 1, lipsync: { synced: 11, total: 12 } },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(c.getByTestId("script-score")).toHaveAttribute("data-band", "Good");
    await expect(c.getByTestId("script-score-counts")).toHaveTextContent("1 weak · moving lips in 11 of 12 scenes");
  },
};
