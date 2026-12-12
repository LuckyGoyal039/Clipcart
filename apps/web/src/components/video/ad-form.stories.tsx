import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { expect, fn, userEvent, within } from "storybook/test";
import { Card } from "@/components/ds/card/card";
import { ImageFrame } from "@/components/ds/image-frame/image-frame";
import { posterUrl } from "./__fixtures__/videos";
import { AdForm } from "./ad-form";

const presenter = (
  <Card padding="sm">
    <ImageFrame src={posterUrl} alt="Presenter: Photo 1" state="ready" aspect="square" />
  </Card>
);

/** Light and dark come from the theme toolbar (and the sb-dark test project). */
const meta = {
  title: "Video/AdForm",
  component: AdForm,
  args: { presenter, presenterReady: true, onSubmit: fn() },
} satisfies Meta<typeof AdForm>;
export default meta;
type Story = StoryObj<typeof meta>;

async function fill(c: ReturnType<typeof within>) {
  await userEvent.type(c.getByTestId("ad-product"), "Sunny Socks");
  await userEvent.type(c.getByTestId("ad-point-1"), "Soft as a cloud");
  await userEvent.type(c.getByTestId("ad-point-2"), "Warm all winter");
}

export const Defaults: Story = {
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(c.getByTestId("ad-submit")).toBeDisabled();
    await expect(c.getByTestId("ad-aspect-portrait")).toHaveAttribute("aria-checked", "true");
    await expect(c.getByTestId("voice-option-en_us_female")).toBeChecked();
    await expect(c.getByText(/You can edit the words/)).toBeInTheDocument();
  },
};

/** The script follows the fields until the words are edited; Rebuild goes back to the template. */
export const BuildsAndEdits: Story = {
  play: async ({ canvasElement, args }) => {
    const c = within(canvasElement);
    await fill(c);
    const box = c.getByTestId("ad-script") as HTMLTextAreaElement;
    await expect(box.value).toContain("Sunny Socks");
    await expect(box.value).toContain("Soft as a cloud. Warm all winter.");
    await userEvent.type(box, " Bye now.");
    await userEvent.type(c.getByTestId("ad-cta"), "Order now");
    await expect(box.value).toMatch(/Bye now\.$/);
    await userEvent.click(c.getByTestId("ad-script-rebuild"));
    await expect(box.value).toMatch(/Order now!$/);
    await userEvent.click(c.getByTestId("ad-submit"));
    await expect(args.onSubmit).toHaveBeenCalledWith({ script: box.value, voice: "en_us_female", aspect: "portrait" });
  },
};

export const NonEnglishIsBlocked: Story = {
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await fill(c);
    await userEvent.type(c.getByTestId("ad-point-3"), "नमस्ते");
    await expect(c.getByText("English only for now with this voice")).toBeInTheDocument();
    await expect(c.getByTestId("ad-submit")).toBeDisabled();
  },
};

export const NoPresenterYet: Story = {
  args: { presenterReady: false },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await fill(c);
    await expect(c.getByTestId("ad-submit")).toBeDisabled();
  },
};

export const ApiError: Story = {
  args: { error: "You can have 2 videos queued or running at once." },
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByTestId("ad-error")).toHaveTextContent("2 videos queued or running");
  },
};
