import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { useState } from "react";
import { expect, fn, userEvent, within } from "storybook/test";
import type { ScriptLineProblem } from "@/lib/script-schemas";
import { posterUrl } from "./__fixtures__/videos";
import type { ScriptImage } from "./script-uploads";
import { estimateLine, SCRIPT_PLACEHOLDER, ScriptWriter, type ScriptEstimate, type ScriptWriterValues } from "./script-writer";

const start: ScriptWriterValues = { story: SCRIPT_PLACEHOLDER, narrator: true, aspect: "landscape", style: "", model: "ltx_2b" };

type Args = {
  initial?: Partial<ScriptWriterValues>;
  images?: ScriptImage[];
  estimate?: ScriptEstimate | null;
  problems?: ScriptLineProblem[];
  narratorLocked?: boolean;
  error?: string | null;
  onNext: () => void;
};

/** The writer is controlled: this keeps its values and the consent in state, as the page does. */
function Controlled({ initial, images = [], estimate = { seconds: 41, scenes: 6, characters: 2 }, problems = [], ...rest }: Args) {
  const [v, setV] = useState<ScriptWriterValues>({ ...start, ...initial });
  const [consent, setConsent] = useState(false);
  const [imgs, setImgs] = useState(images);
  return (
    <ScriptWriter
      values={v}
      onChange={(p) => setV((cur) => ({ ...cur, ...p }))}
      images={imgs}
      onAddImages={() => {}}
      onRemoveImage={(k) => setImgs((xs) => xs.filter((x) => x.key !== k))}
      consent={consent}
      onConsentChange={setConsent}
      estimate={estimate}
      problems={problems}
      {...rest}
    />
  );
}

const meta = {
  title: "Video/ScriptWriter",
  component: Controlled,
  args: { onNext: fn() },
  decorators: [(S) => <div style={{ maxWidth: 768 }}><S /></div>],
} satisfies Meta<typeof Controlled>;
export default meta;
type Story = StoryObj<typeof meta>;

/** The sample story: the live estimate line, and Next goes to the cast. */
export const Default: Story = {
  play: async ({ canvasElement, args }) => {
    const c = within(canvasElement);
    await expect(c.getByTestId("script-estimate")).toHaveTextContent("about 41 s · 6 scenes · 2 characters");
    await expect(c.queryByTestId("script-problems")).toBeNull();
    await userEvent.click(c.getByTestId("script-next"));
    await expect(args.onNext).toHaveBeenCalledTimes(1);
  },
};

/** A story longer than 12 minutes reads 12 min, with no warning (the rest is cut). */
export const OverTwelveMinutes: Story = {
  args: { estimate: { seconds: 1500, scenes: 160, characters: 5 } },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(c.getByTestId("script-estimate")).toHaveTextContent("about 12 min · 160 scenes · 5 characters");
    await expect(c.queryByRole("alert")).toBeNull();
    await expect(estimateLine({ seconds: 260, scenes: 52, characters: 3 })).toBe("about 4 min 20 s · 52 scenes · 3 characters");
  },
};

/** A non-English line: listed with its line number, and Next stays off. */
export const Problems: Story = {
  args: { problems: [{ line: 3, message: "Write this line in English (the voices speak English only)." }] },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(c.getByTestId("script-problem")).toHaveTextContent("Line 3: Write this line in English");
    await expect(c.getByTestId("script-next")).toBeDisabled();
  },
};

/** Images added: the consent box appears and Next waits for it. */
export const WithImages: Story = {
  args: {
    images: [
      { key: "img1", name: "Anna.jpg", previewUrl: posterUrl, status: "ready" },
      { key: "img2", name: "ben.png", previewUrl: posterUrl, status: "ready" },
    ],
  },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(c.getByTestId("script-next")).toBeDisabled();
    await expect(c.getByTestId("script-missing")).toHaveTextContent("Confirm you may use these faces.");
    await userEvent.click(c.getByTestId("script-consent"));
    await expect(c.getByTestId("script-next")).toBeEnabled();
  },
};

/** Nobody speaks: the narrator reads it and cannot be switched off. */
export const AllNarration: Story = {
  args: { initial: { story: "A lighthouse stands alone on a cliff.\nWaves crash below it." }, narratorLocked: true, estimate: { seconds: 10, scenes: 2, characters: 0 } },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(c.getByTestId("script-narrator")).toBeChecked();
    await expect(c.getByTestId("script-narrator")).toBeDisabled();
  },
};

export const Empty: Story = {
  args: { initial: { story: "" }, estimate: null },
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByTestId("script-next")).toBeDisabled();
  },
};
