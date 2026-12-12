import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { expect, fn, userEvent, within } from "storybook/test";
import { posterUrl } from "./__fixtures__/videos";
import { TalkingForm } from "./talking-form";

const meta = {
  title: "Video/TalkingForm",
  component: TalkingForm,
  args: { source: { thumbnailUrl: posterUrl, label: "Photo 2 of Ada" }, onSubmit: fn() },
} satisfies Meta<typeof TalkingForm>;
export default meta;
type Story = StoryObj<typeof meta>;

const checked = (group: HTMLElement) => within(group).getAllByRole("radio").find((r) => r.getAttribute("aria-checked") === "true");

export const Defaults: Story = {
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(c.getByTestId("talk-script")).toHaveValue("");
    await expect(c.getByTestId("talk-script")).toHaveAttribute("dir", "auto");
    await expect(c.getByTestId("talk-script")).not.toHaveAttribute("maxlength");
    await expect(c.getByTestId("talk-count")).toHaveTextContent("0 / 2500");
    await expect(c.getByTestId("voice-option-en_us_female")).toBeChecked();
    await expect(checked(c.getByTestId("talk-aspect"))).toHaveTextContent("Source");
    await expect(c.getByText(/English only for now/)).toBeInTheDocument();
    await expect(c.getByTestId("talk-submit")).toBeDisabled();
    await expect(c.queryByText("Must be 1-2500 characters")).toBeNull(); // no error before the user types
  },
};

/** Whitespace, emoji-only and punctuation-only scripts show the API's message and keep submit disabled. */
export const InvalidScripts: Story = {
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    const box = c.getByTestId("talk-script");
    await userEvent.type(box, "   ");
    await expect(c.getByText("Must not be empty or whitespace only")).toBeInTheDocument();
    await expect(c.getByTestId("talk-submit")).toBeDisabled();
    await userEvent.clear(box);
    await userEvent.type(box, "?!...");
    await expect(c.getByText("The script needs at least one word.")).toBeInTheDocument();
    await expect(box).toHaveAttribute("aria-invalid", "true");
    await userEvent.clear(box);
    await userEvent.type(box, "Hello");
    await expect(c.getByTestId("talk-submit")).toBeEnabled();
    await expect(box).not.toHaveAttribute("aria-invalid");
  },
};

/** The owner's rule: non-Latin scripts are refused up front, with the same message as the API. */
export const NonEnglishIsBlocked: Story = {
  args: { defaults: { script: "Hello مرحبا" } },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(c.getByText("English only for now with this voice")).toBeInTheDocument();
    await expect(c.getByTestId("talk-submit")).toBeDisabled();
  },
};

/** 2499 emoji + "a" is 2500 code points (4999 UTF-16 units): allowed. One more emoji is 2501: blocked. */
export const CountsCodePoints: Story = {
  args: { defaults: { script: "\u{1F600}".repeat(2499) + "a" } },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(c.getByTestId("talk-count")).toHaveTextContent("2500 / 2500");
    await expect(c.getByTestId("talk-submit")).toBeEnabled();
    await userEvent.type(c.getByTestId("talk-script"), "\u{1F600}");
    await expect(c.getByTestId("talk-count")).toHaveTextContent("2501 / 2500");
    await expect(c.getByText("Must be 1-2500 characters")).toBeInTheDocument();
    await expect(c.getByTestId("talk-submit")).toBeDisabled();
  },
};

/** Markup is plain text: submit sends the script exactly as typed, with the chosen voice and aspect. */
export const SubmitSendsTheExactPayload: Story = {
  args: { onSubmit: fn() },
  play: async ({ canvasElement, args }) => {
    const c = within(canvasElement);
    await userEvent.type(c.getByTestId("talk-script"), "Hi <b>there</b> & welcome");
    await userEvent.click(c.getByTestId("voice-option-en_us_male"));
    await userEvent.click(c.getByTestId("talk-aspect-square"));
    await userEvent.click(c.getByTestId("talk-submit"));
    await expect(args.onSubmit).toHaveBeenCalledTimes(1);
    await expect(args.onSubmit).toHaveBeenCalledWith({ script: "Hi <b>there</b> & welcome", voice: "en_us_male", aspect: "square" });
  },
};

export const Busy: Story = {
  args: { busy: true, defaults: { script: "Hello there" }, onSubmit: fn() },
  play: async ({ canvasElement, args }) => {
    const b = within(canvasElement).getByTestId("talk-submit");
    await expect(b).toHaveAttribute("aria-busy", "true");
    await userEvent.click(b, { pointerEventsCheck: 0 });
    await userEvent.click(b, { pointerEventsCheck: 0 });
    await expect(args.onSubmit).not.toHaveBeenCalled();
  },
};

/** A slow submit: the second click while the first is in flight sends nothing. */
export const DoubleClick: Story = {
  args: { defaults: { script: "Hello there" }, onSubmit: fn(() => new Promise<void>((r) => setTimeout(r, 300))) },
  play: async ({ canvasElement, args }) => {
    await userEvent.dblClick(within(canvasElement).getByTestId("talk-submit"));
    await expect(args.onSubmit).toHaveBeenCalledTimes(1);
  },
};

export const ApiError: Story = {
  args: { defaults: { script: "Hello there" }, error: "You can have 2 videos queued or running at once." },
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByTestId("talk-error")).toHaveTextContent("2 videos queued or running");
  },
};

/** The estimate is code points / 14, rounded up: 140 characters is about 10 s. */
export const Estimate: Story = {
  args: { defaults: { script: "a".repeat(140) } },
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByText(/About 10 s\./)).toBeInTheDocument();
  },
};
