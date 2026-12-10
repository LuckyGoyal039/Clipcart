import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { useState } from "react";
import { expect, fn, userEvent, within } from "storybook/test";
import type { VoiceId } from "@/lib/voices";
import { VoicePicker } from "./voice-picker";

function Controlled({ onValueChange, start = "en_us_female" as VoiceId }: { onValueChange: (v: VoiceId) => void; start?: VoiceId }) {
  const [v, setV] = useState<VoiceId>(start);
  return (
    <VoicePicker
      value={v}
      onValueChange={(next) => {
        setV(next);
        onValueChange(next);
      }}
    />
  );
}

const meta = {
  title: "Video/VoicePicker",
  component: Controlled,
  args: { onValueChange: fn() },
} satisfies Meta<typeof Controlled>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(c.getByRole("group", { name: "Voice" })).toBeInTheDocument();
    await expect(c.getByTestId("voice-option-en_us_female")).toBeChecked();
    await expect(c.getByText("Female")).toBeInTheDocument();
    await expect(c.getAllByText("US English")).toHaveLength(2);
    await expect(c.queryByRole("button")).toBeNull(); // no preview until the Kokoro voice
  },
};

/** Native radios: arrow keys move the choice, one Tab stop for the group. */
export const Keyboard: Story = {
  play: async ({ canvasElement, args }) => {
    const c = within(canvasElement);
    await userEvent.click(c.getByTestId("voice-option-en_us_female"));
    await userEvent.keyboard("{ArrowDown}");
    await expect(c.getByTestId("voice-option-en_us_male")).toBeChecked();
    await expect(c.getByTestId("voice-option-en_us_male")).toHaveFocus();
    await expect(args.onValueChange).toHaveBeenLastCalledWith("en_us_male");
  },
};

export const MaleSelected: Story = {
  args: { start: "en_us_male" },
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByTestId("voice-option-en_us_male")).toBeChecked();
  },
};
