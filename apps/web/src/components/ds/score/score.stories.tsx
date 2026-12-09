import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { expect, within } from "storybook/test";
import { ImageFrame } from "../image-frame/image-frame";
import { Row, samplePhoto, Stack } from "../_story/helpers";
import { ScoreBadge, ScoreMeter, type ScoreTone } from "./score";

const BANDS: { tone: ScoreTone; label: string; value: number | null }[] = [
  { tone: "strong", label: "Strong match", value: 0.62 },
  { tone: "likely", label: "Likely same person", value: 0.47 },
  { tone: "weak", label: "Weak match", value: 0.31 },
  { tone: "different", label: "Looks different", value: 0.12 },
  { tone: "none", label: "No face found", value: null },
];

const meta = { title: "Display/Score", component: ScoreBadge, args: BANDS[0] } satisfies Meta<typeof ScoreBadge>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Playground: Story = {};

export const Matrix: Story = {
  render: () => (
    <Stack>
      <Row label="soft">
        {BANDS.map((b) => (
          <ScoreBadge key={b.tone} {...b} />
        ))}
      </Row>
      <Row label="small">
        {BANDS.map((b) => (
          <ScoreBadge key={b.tone} {...b} size="sm" />
        ))}
      </Row>
      <div className="grid max-w-xl grid-cols-3 gap-3">
        {BANDS.slice(0, 3).map((b, i) => (
          <ImageFrame key={b.tone} src={samplePhoto(i)} alt={`Sample ${i + 1}`} bottomLeft={<ScoreBadge {...b} overlay size="sm" testId={`overlay-${b.tone}`} />} />
        ))}
      </div>
      <div className="max-w-sm space-y-3">
        {BANDS.map((b) => (
          <ScoreMeter key={b.tone} value={b.value} label={`${b.label} meter`} tone={b.tone} ticks={[0.25, 0.4, 0.55]} testId={`meter-${b.tone}`} />
        ))}
      </div>
    </Stack>
  ),
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    const meter = within(c.getByTestId("meter-strong")).getByRole("meter", { name: "Strong match meter" });
    await expect(meter).toHaveAttribute("aria-valuenow", "0.62");
    await expect(within(c.getByTestId("meter-none")).getByRole("img")).toHaveAccessibleName("No face found meter: no score");
    // Overlay pills use the dark tokens in both themes.
    await expect(c.getByTestId("overlay-strong").className).toMatch(/\bdark\b/);
  },
};

/** Tight cells (a 2×2 results grid): only the number shows; the band is still read out and in the tooltip. */
export const HiddenLabel: Story = {
  args: { ...BANDS[1], overlay: true, size: "sm", hideLabel: true, title: "Likely same person", testId: "compact" },
  play: async ({ canvasElement }) => {
    const badge = within(canvasElement).getByTestId("compact");
    await expect(badge).toHaveTextContent("0.47Likely same person");
    await expect(within(badge).getByText("Likely same person")).toHaveClass("sr-only");
  },
};
