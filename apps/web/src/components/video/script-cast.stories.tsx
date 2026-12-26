import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { expect, fn, userEvent, within } from "storybook/test";
import { posterUrl } from "./__fixtures__/videos";
import { ScriptCast, voiceOptions, type CastRowView } from "./script-cast";

const anna: CastRowView = {
  key: "anna",
  name: "Anna",
  description: "a woman in her 30s, red coat",
  gender: "female",
  voice: "en_us_female",
  source: "ai",
  slot: { kind: "ai", state: "ready", thumbnailUrl: posterUrl },
  ready: true,
  characterId: null,
  imageKey: null,
  notice: null,
};
const ben: CastRowView = {
  key: "ben",
  name: "Ben",
  description: "a tall man with a grey beard",
  gender: "male",
  voice: "en_us_male",
  source: "ai",
  slot: { kind: "empty" },
  ready: false,
  characterId: null,
  imageKey: null,
  notice: null,
};

const meta = {
  title: "Video/ScriptCast",
  component: ScriptCast,
  args: {
    rows: [anna, ben],
    characters: [{ id: "c0ffee00-1111-4222-8333-444455556666", name: "Ada" }],
    images: [],
    narratorVoice: "en_narrator",
    offScreen: [],
    onDescription: fn(),
    onGender: fn(),
    onVoice: fn(),
    onSource: fn(),
    onPortrait: fn(),
    onPickCharacter: fn(),
    onPickImage: fn(),
    onNarratorVoice: fn(),
    onMakeAll: fn(),
    onBack: fn(),
    onGenerate: fn(),
    portraitBusy: [],
    estimate: "about 41 s · 6 scenes · 2 characters",
  },
  decorators: [(S) => <div style={{ maxWidth: 768 }}><S /></div>],
} satisfies Meta<typeof ScriptCast>;
export default meta;
type Story = StoryObj<typeof meta>;

/** Ben has no picture yet: Generate waits; "Make portrait" and "Make 1 AI portrait" both ask for it. */
export const NeedsAPortrait: Story = {
  play: async ({ canvasElement, args }) => {
    const c = within(canvasElement);
    const rows = c.getAllByTestId("script-cast-row");
    await expect(rows).toHaveLength(2);
    await expect(rows[0]).toHaveAttribute("data-ready", "true");
    await expect(rows[1]).toHaveAttribute("data-ready", "false");
    await expect(c.getByTestId("script-generate")).toBeDisabled();
    await expect(c.getByTestId("script-cast-missing")).toHaveTextContent("1 character still needs a picture.");
    await userEvent.click(within(rows[1]).getByTestId("script-cast-portrait"));
    await expect(args.onPortrait).toHaveBeenCalledWith("ben");
    await userEvent.click(c.getByTestId("script-portraits-all"));
    await expect(args.onMakeAll).toHaveBeenCalledTimes(1);
    // The gender chip and the voice select (the gender's voices first).
    await userEvent.click(within(rows[1]).getByTestId("script-cast-gender-female"));
    await expect(args.onGender).toHaveBeenCalledWith("ben", "female");
    await expect(c.getByTestId("script-narrator-voice")).toHaveValue("en_narrator");
  },
};

/** Every picture ready: Generate is on and sends. */
export const Ready: Story = {
  args: { rows: [anna, { ...ben, slot: { kind: "character", name: "Ada", thumbnailUrl: posterUrl }, source: "character", characterId: "c0ffee00-1111-4222-8333-444455556666", ready: true }] },
  play: async ({ canvasElement, args }) => {
    const c = within(canvasElement);
    await expect(c.getByTestId("script-cast-missing")).toHaveTextContent("Ready: about 41 s · 6 scenes · 2 characters.");
    await userEvent.click(c.getByTestId("script-generate"));
    await expect(args.onGenerate).toHaveBeenCalledTimes(1);
    await expect(c.getAllByTestId("script-cast-character")[0]).toHaveValue("c0ffee00-1111-4222-8333-444455556666");
  },
};

/** An uploaded image while its face check runs, and a row told why its picture could not be used. */
export const UploadAndNotice: Story = {
  args: {
    images: [{ key: "img1", name: "Anna.jpg" }],
    rows: [
      { ...anna, source: "upload", slot: { kind: "upload", previewUrl: posterUrl, phase: "checking" }, ready: false, imageKey: "img1" },
      { ...ben, notice: { title: "No free character slot — use an AI portrait", detail: "You already have 5 characters, so this picture can't become one." } },
    ],
  },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(c.getAllByTestId("script-cast-picture-state")[0]).toHaveTextContent("Checking photo…");
    await expect(c.getByTestId("script-cast-notice")).toHaveTextContent("No free character slot");
  },
};

/** A portrait still being made, and a speaker past the on-screen limit. */
export const LoadingAndOffScreen: Story = {
  args: { rows: [{ ...anna, slot: { kind: "ai", state: "loading", thumbnailUrl: null }, ready: false }], offScreen: ["Radio host"], narratorVoice: null },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(c.getByTestId("script-cast-portrait")).toBeDisabled();
    await expect(c.getByTestId("script-cast-offscreen")).toHaveTextContent("Radio host");
    await expect(c.queryByTestId("script-cast-narrator")).toBeNull();
    await expect(voiceOptions("male")[0].value).toBe("en_us_male");
  },
};

/** Nobody speaks: no pictures needed. */
export const NoCast: Story = {
  args: { rows: [] },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(c.getByTestId("script-cast-none")).toBeInTheDocument();
    await expect(c.getByTestId("script-generate")).toBeEnabled();
  },
};
