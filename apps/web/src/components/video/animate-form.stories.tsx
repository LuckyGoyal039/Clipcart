import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { expect, fireEvent, fn, userEvent, waitFor, within } from "storybook/test";
import { DEFAULT_VIDEO_CAPABILITIES, LEGACY_VIDEO_CAPABILITIES } from "@/lib/video-capabilities";
import { posterUrl } from "./__fixtures__/videos";
import { AnimateForm } from "./animate-form";
import { EMPTY_CANDIDATES } from "./end-frame-field";
import type { EndFrameChoice } from "./end-frame-picker";

const END: EndFrameChoice = { kind: "generation_image", imageId: "00000000-0000-4000-8000-000000000042", thumbnailUrl: posterUrl, label: "Image 2" };

const meta = {
  title: "Video/AnimateForm",
  component: AnimateForm,
  args: {
    source: { thumbnailUrl: posterUrl, label: "Image 1 of “portrait in a park”", id: "00000000-0000-4000-8000-000000000001" },
    defaults: { prompt: "subtle natural motion" },
    onSubmit: fn(),
    endFrame: { ...EMPTY_CANDIDATES, items: [END], onOpen: fn() },
  },
} satisfies Meta<typeof AnimateForm>;
export default meta;
type Story = StoryObj<typeof meta>;

const checked = (group: HTMLElement) => within(group).getAllByRole("radio").find((r) => r.getAttribute("aria-checked") === "true");

export const Defaults: Story = {
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(checked(c.getByTestId("animate-duration"))).toHaveTextContent("4 s");
    await expect(checked(c.getByTestId("animate-motion"))).toHaveTextContent("Auto");
    await expect(checked(c.getByTestId("animate-aspect"))).toHaveTextContent("Source");
    await expect(c.getByTestId("animate-prompt")).toHaveValue("subtle natural motion");
    await expect(c.getByText(/21\/500 characters/)).toBeInTheDocument();
    await expect(c.getByTestId("animate-intensity")).toHaveValue("50");
    await expect(c.getByTestId("animate-intensity")).toHaveAttribute("aria-valuetext", "50 · Medium");
    await expect(c.getByTestId("animate-end-choose")).toBeInTheDocument();
    await expect(c.queryByTestId("animate-end-thumb")).toBeNull();
    await expect(c.getByTestId("animate-submit")).toBeEnabled();
  },
};

export const EmptyPromptDisablesSubmit: Story = {
  args: { defaults: { prompt: "" } },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(c.getByTestId("animate-submit")).toBeDisabled();
    await userEvent.type(c.getByTestId("animate-prompt"), "   ");
    await expect(c.getByTestId("animate-submit")).toBeDisabled();
    await userEvent.type(c.getByTestId("animate-prompt"), "x");
    await expect(c.getByTestId("animate-submit")).toBeEnabled();
  },
};

export const TooLong: Story = {
  args: { defaults: { prompt: "a".repeat(501) } },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(c.getByText("Use at most 500 characters.")).toBeInTheDocument();
    await expect(c.getByTestId("animate-prompt")).toHaveAttribute("aria-invalid", "true");
    await expect(c.getByTestId("animate-submit")).toBeDisabled();
  },
};

/** Arrow keys move through the radio groups, then submit sends exactly the chosen payload. */
export const KeyboardAndSubmit: Story = {
  args: { onSubmit: fn() },
  play: async ({ canvasElement, args }) => {
    const c = within(canvasElement);
    await userEvent.click(c.getByTestId("animate-duration-4"));
    await userEvent.keyboard("{ArrowLeft}");
    await expect(c.getByTestId("animate-duration-3")).toHaveAttribute("aria-checked", "true");
    await expect(c.getByTestId("animate-duration-3")).toHaveFocus();
    await userEvent.click(c.getByTestId("animate-motion-zoom_out"));
    await userEvent.keyboard("{ArrowRight}");
    await expect(c.getByTestId("animate-motion-pan_left")).toHaveAttribute("aria-checked", "true");
    await userEvent.click(c.getByTestId("animate-aspect-square"));
    const prompt = c.getByTestId("animate-prompt");
    await userEvent.clear(prompt);
    await userEvent.type(prompt, "slow pan");
    await userEvent.click(c.getByTestId("animate-submit"));
    await expect(args.onSubmit).toHaveBeenCalledTimes(1);
    await expect(args.onSubmit).toHaveBeenCalledWith({ prompt: "slow pan", durationS: 3, camera: "pan_left", intensity: 50, aspect: "square", endFrame: null });
  },
};

/** The native range input (the real arrow keys are covered by the Playwright UI spec). */
export const IntensityReadout: Story = {
  args: { onSubmit: fn() },
  play: async ({ canvasElement, args }) => {
    const c = within(canvasElement);
    await userEvent.click(c.getByTestId("animate-motion-dolly_in"));
    const slider = c.getByTestId("animate-intensity");
    fireEvent.change(slider, { target: { value: "70" } });
    await expect(slider).toHaveAttribute("aria-valuetext", "70 · Medium");
    await expect(c.getByText("70 · Medium")).toBeInTheDocument();
    fireEvent.change(slider, { target: { value: "75" } });
    await expect(slider).toHaveAttribute("aria-valuetext", "75 · Strong");
    await userEvent.click(c.getByTestId("animate-submit"));
    await expect(args.onSubmit).toHaveBeenCalledWith(expect.objectContaining({ camera: "dolly_in", intensity: 75 }));
  },
};

export const WithEndFrame: Story = {
  args: { onSubmit: fn() },
  play: async ({ canvasElement, args }) => {
    const c = within(canvasElement);
    await userEvent.click(c.getByTestId("animate-end-choose"));
    const dialog = await within(document.body).findByRole("dialog", { name: "Choose the end frame" });
    await userEvent.click(within(dialog).getByTestId("end-picker-item"));
    await waitFor(() => expect(within(document.body).queryByRole("dialog")).toBeNull());
    await expect(c.getByTestId("animate-end-thumb")).toBeInTheDocument();
    await userEvent.click(c.getByTestId("animate-submit"));
    await expect(args.onSubmit).toHaveBeenLastCalledWith(expect.objectContaining({ endFrame: END }));
    await userEvent.click(c.getByTestId("animate-end-remove"));
    await expect(c.queryByTestId("animate-end-thumb")).toBeNull();
    await userEvent.click(c.getByTestId("animate-submit"));
    await expect(args.onSubmit).toHaveBeenLastCalledWith(expect.objectContaining({ endFrame: null }));
  },
};

export const StaticDisablesIntensity: Story = {
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await userEvent.click(c.getByTestId("animate-motion-static"));
    await expect(c.getByTestId("animate-intensity")).toBeDisabled();
    await expect(c.getByText("Static has no camera move.")).toBeInTheDocument();
    await userEvent.click(c.getByTestId("animate-motion-dolly_in"));
    await expect(c.getByTestId("animate-intensity")).toBeEnabled();
  },
};

export const EngineWithoutEndFrame: Story = {
  args: { capabilities: { ...LEGACY_VIDEO_CAPABILITIES, engine: "kenburns@1", source: "worker", durations: [3, 4], aspects: ["source", "square"] } },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(c.getByTestId("animate-source")).toBeInTheDocument();
    await expect(c.queryByTestId("animate-end-field")).toBeNull();
    const cams = within(c.getByTestId("animate-motion")).getAllByRole("radio");
    await expect(cams.filter((r) => (r as HTMLButtonElement).disabled)).toHaveLength(13);
    await expect(c.getByTestId("animate-duration-5")).toBeDisabled();
    await expect(c.getByTestId("animate-aspect-landscape")).toBeDisabled();
    await expect(c.getByTestId("animate-intensity")).toBeDisabled();
    await expect(c.getByText("The current video engine ignores intensity.")).toBeInTheDocument();
  },
};

export const DefaultsNameUnsupportedCamera: Story = {
  args: { defaults: { prompt: "x", camera: "orbit_left" }, capabilities: { ...DEFAULT_VIDEO_CAPABILITIES, cameras: ["auto", "zoom_in"] }, onSubmit: fn() },
  play: async ({ canvasElement, args }) => {
    const c = within(canvasElement);
    await expect(c.getByTestId("animate-motion-auto")).toHaveAttribute("aria-checked", "true");
    await expect(c.getByTestId("animate-motion-orbit_left")).toBeDisabled();
    await userEvent.click(c.getByTestId("animate-submit"));
    await expect(args.onSubmit).toHaveBeenCalledWith(expect.objectContaining({ camera: "auto" }));
  },
};

export const Busy: Story = {
  args: { busy: true, onSubmit: fn() },
  play: async ({ canvasElement, args }) => {
    const b = within(canvasElement).getByTestId("animate-submit");
    await expect(b).toHaveAttribute("aria-busy", "true");
    await userEvent.click(b, { pointerEventsCheck: 0 });
    await userEvent.click(b, { pointerEventsCheck: 0 });
    await expect(args.onSubmit).not.toHaveBeenCalled();
  },
};

/** A slow submit: the second click while the first is in flight sends nothing. */
export const DoubleClick: Story = {
  args: { onSubmit: fn(() => new Promise<void>((r) => setTimeout(r, 300))) },
  play: async ({ canvasElement, args }) => {
    const b = within(canvasElement).getByTestId("animate-submit");
    await userEvent.dblClick(b);
    await expect(args.onSubmit).toHaveBeenCalledTimes(1);
  },
};

export const ApiError: Story = {
  args: { error: "You can have 2 videos queued or running at once." },
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByTestId("animate-error")).toHaveTextContent("2 videos queued or running");
  },
};

export const LoadingSource: Story = {
  args: { source: { thumbnailUrl: null, label: "Loading the image", loading: true } },
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByTestId("animate-source")).toHaveAttribute("aria-busy", "true");
  },
};
