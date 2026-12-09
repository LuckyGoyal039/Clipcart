import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { expect, fn, userEvent, within } from "storybook/test";
import { posterUrl } from "./__fixtures__/videos";
import { AnimateForm } from "./animate-form";

const meta = {
  title: "Video/AnimateForm",
  component: AnimateForm,
  args: { source: { thumbnailUrl: posterUrl, label: "Image 1 of “portrait in a park”" }, defaults: { prompt: "subtle natural motion" }, onSubmit: fn() },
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

/** Arrow keys move through each SegmentedControl, then submit sends exactly the chosen payload. */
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
    await expect(args.onSubmit).toHaveBeenCalledWith({ prompt: "slow pan", durationS: 3, motion: "pan_left", aspect: "square" });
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
