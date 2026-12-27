import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { useState } from "react";
import { expect, fn, userEvent, within } from "storybook/test";
import type { StoryCard } from "@/hooks/use-storyboard";
import type { Generation } from "@/lib/api-types";
import { posterUrl } from "./__fixtures__/videos";
import { StoryboardGrid } from "./storyboard-grid";

/** A storyboard keyframe (one image) in the given state. */
const keyframe = (n: number, status: Generation["status"] = "succeeded"): Generation => {
  const id = `${n}${n}${n}${n}${n}${n}${n}${n}-1111-4222-8333-444455556666`;
  return {
    id,
    characterId: "11111111-1111-4111-8111-111111111111",
    loraId: null,
    baseModel: "sdxl",
    faceMethod: "instantid",
    prompt: `scene ${n}, cinematic`,
    negativePrompt: null,
    numImages: 1,
    seed: 1000 + n,
    settings: { steps: 30, guidanceScale: 5, width: 1216, height: 832, identityStrength: 0.8, loraStrength: 0 },
    status,
    stage: status === "succeeded" ? "done" : "generating",
    progress: status === "succeeded" ? 1 : 0.4,
    queuePosition: null,
    pack: { id: "99999999-1111-4222-8333-444455556666", name: "Storyboard" },
    images:
      status === "succeeded"
        ? [{ id: `${id.slice(0, 8)}-aaaa-4222-8333-444455556666`, position: 0, seed: 1000 + n, url: posterUrl, thumbnailUrl: posterUrl, width: 1216, height: 832, faceDetected: true, scores: { arcface: 0.71, facenet: null, identityPass: true, clip: null } }]
        : [],
    timings: { queueMs: null, coldStartMs: null, runMs: null, totalMs: null },
    gpuType: null,
    costUsd: null,
    error: null,
    createdAt: "2026-12-20T10:00:00.000Z",
    startedAt: null,
    completedAt: null,
  };
};

const card = (n: number, over: Partial<StoryCard> = {}): StoryCard => ({
  key: `card-${n}`,
  line: `scene line ${n}`,
  seq: 0,
  place: "a small kitchen",
  generationIds: [keyframe(n).id],
  pick: null,
  motion: `scene line ${n}`,
  camera: "auto",
  join: "cut",
  ...over,
});

const ready = [
  card(1),
  card(2),
  card(3, { seq: 1, place: "a rainy street", join: "dissolve" }),
  card(4, { seq: 1, place: "a rainy street" }),
];

const images = { items: [], loading: false, error: null, onRetry: fn(), hasMore: false, onLoadMore: fn() };

type Args = {
  initial: StoryCard[];
  keyframes: Generation[];
  script?: string;
  endFrame?: boolean;
  onSubmit: () => void;
  onReroll: (key: string) => void;
};

/** The grid is controlled: this keeps the cards in state, as the page does. */
function Controlled({ initial, keyframes, script = "", endFrame, onSubmit, onReroll }: Args) {
  const [cards, setCards] = useState(initial);
  return (
    <StoryboardGrid
      cards={cards}
      known={new Map(keyframes.map((g) => [g.id, g]))}
      endFrame={endFrame}
      images={images}
      onCardChange={(key, patch) => setCards((cs) => cs.map((c) => (c.key === key ? { ...c, ...patch } : c)))}
      onReroll={onReroll}
      onRemove={(key) => setCards((cs) => cs.filter((c) => c.key !== key))}
      script={script}
      voiceLabel="Female"
      onBack={fn()}
      onSubmit={onSubmit}
    />
  );
}

const meta = {
  title: "Video/StoryboardGrid",
  component: Controlled,
  args: { initial: ready, keyframes: [1, 2, 3, 4].map((n) => keyframe(n)), onSubmit: fn(), onReroll: fn() },
  decorators: [(S) => <div style={{ maxWidth: 896 }}><S /></div>],
} satisfies Meta<typeof Controlled>;
export default meta;
type Story = StoryObj<typeof meta>;

/** Four ready keyframes in two sequences: seams default to cut inside and dissolve between; Make video is on. */
export const Ready: Story = {
  play: async ({ canvasElement, args }) => {
    const c = within(canvasElement);
    await expect(c.getAllByTestId("story-card")).toHaveLength(4);
    await expect(c.getAllByTestId("story-sequence").map((h) => h.textContent)).toEqual(["Sequence 1 · a small kitchen", "Sequence 2 · a rainy street"]);
    const seams = c.getAllByTestId("story-seam");
    await expect(seams.map((s) => s.getAttribute("data-value"))).toEqual(["cut", "dissolve", "cut"]);
    // Continue is off only across the sequence change.
    await expect(within(seams[1]).getByTestId("story-seam-continue")).toBeDisabled();
    await expect(within(seams[2]).getByTestId("story-seam-continue")).toBeEnabled();
    await userEvent.click(within(seams[2]).getByTestId("story-seam-continue"));
    await expect(c.getByTestId("story-estimate")).toHaveTextContent("4 scenes · 2 sequences");
    await expect(c.getByTestId("story-estimate")).toHaveTextContent("about 19 s");
    await expect(c.getByTestId("story-estimate")).toHaveTextContent("1 cut · 1 dissolve · 1 continue");
    await expect(c.getByTestId("story-voiceover-summary")).toHaveTextContent("No voiceover.");
    await userEvent.click(c.getByTestId("story-submit"));
    await expect(args.onSubmit).toHaveBeenCalledTimes(1);
  },
};

/** One keyframe still rendering: its card waits and Make video stays off. */
export const KeyframeRendering: Story = {
  args: { keyframes: [keyframe(1), keyframe(2), keyframe(3, "running"), keyframe(4)] },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(c.getAllByTestId("story-card")[2]).toHaveAttribute("data-ready", "false");
    await expect(c.getAllByTestId("story-card-frame")[2]).toHaveAttribute("data-state", "loading");
    await expect(c.getByTestId("story-missing")).toHaveTextContent("1 scene still needs a keyframe.");
    await expect(c.getByTestId("story-submit")).toBeDisabled();
  },
};

/** Re-roll asks the page for one more keyframe; removing a scene is off at the 2-scene minimum. */
export const RerollAndRemove: Story = {
  args: { initial: ready.slice(0, 2) },
  play: async ({ canvasElement, args }) => {
    const c = within(canvasElement);
    await userEvent.click(c.getAllByTestId("story-card-reroll")[1]);
    await expect(args.onReroll).toHaveBeenCalledWith("card-2");
    for (const b of c.getAllByTestId("story-card-remove")) await expect(b).toBeDisabled();
  },
};

/** A voiceover longer than the story: the warning shows under the estimate. */
export const SpeechTooLong: Story = {
  args: { script: "A long voiceover that keeps on going. ".repeat(12) },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(c.getByTestId("story-voiceover-summary")).toHaveTextContent("Voiceover: Female, 456 characters.");
    await expect(c.getByTestId("story-speech-warning")).toBeInTheDocument();
  },
};

/** No end-frame engine: Continue is off at every seam. */
export const NoEndFrame: Story = {
  args: { endFrame: false },
  play: async ({ canvasElement }) => {
    for (const b of within(canvasElement).getAllByTestId("story-seam-continue")) await expect(b).toBeDisabled();
  },
};
