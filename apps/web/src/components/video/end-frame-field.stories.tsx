import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { useState } from "react";
import { expect, fn, userEvent, waitFor, within } from "storybook/test";
import { posterUrl } from "./__fixtures__/videos";
import { EMPTY_CANDIDATES, EndFrameField } from "./end-frame-field";
import type { EndFrameChoice } from "./end-frame-picker";

const PHOTO: EndFrameChoice = { kind: "character_photo", photoId: "00000000-0000-4000-8000-000000000007", thumbnailUrl: posterUrl, label: "Photo 7" };

function Controlled({ enabled = true, onOpen = fn(), onChange = fn() }: { enabled?: boolean; onOpen?: () => void; onChange?: (c: EndFrameChoice | null) => void }) {
  const [value, setValue] = useState<EndFrameChoice | null>(null);
  return (
    <div className="max-w-md">
      <EndFrameField
        source={{ thumbnailUrl: posterUrl, label: "Image 1 of “portrait in a park”", id: "start" }}
        enabled={enabled}
        value={value}
        onChange={(c) => {
          setValue(c);
          onChange(c);
        }}
        candidates={{ ...EMPTY_CANDIDATES, items: [PHOTO], onOpen }}
      />
    </div>
  );
}

const meta = {
  title: "Video/EndFrameField",
  component: Controlled,
  args: { onOpen: fn(), onChange: fn() },
} satisfies Meta<typeof Controlled>;
export default meta;
type Story = StoryObj<typeof meta>;

export const ChooseChangeRemove: Story = {
  play: async ({ canvasElement, args }) => {
    const c = within(canvasElement);
    await expect(c.getByTestId("animate-source")).toBeInTheDocument();
    await expect(c.getByText("Optional. The clip moves on the start frame, then blends into the end frame.")).toBeInTheDocument();
    await userEvent.click(c.getByTestId("animate-end-choose"));
    await expect(args.onOpen).toHaveBeenCalledTimes(1);
    const dialog = await within(document.body).findByRole("dialog");
    await userEvent.click(within(dialog).getByTestId("end-picker-item"));
    await expect(args.onChange).toHaveBeenLastCalledWith(PHOTO);
    await waitFor(() => expect(within(document.body).queryByRole("dialog")).toBeNull());
    await expect(c.getByTestId("animate-end-thumb")).toBeInTheDocument();
    await userEvent.click(c.getByTestId("animate-end-remove"));
    await expect(args.onChange).toHaveBeenLastCalledWith(null);
    await expect(c.getByTestId("animate-end-choose")).toBeInTheDocument();
    await waitFor(() => expect(c.getByTestId("animate-end-choose")).toHaveFocus());
  },
};

export const EngineWithoutEndFrames: Story = {
  args: { enabled: false },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(c.getByTestId("animate-source")).toBeInTheDocument();
    await expect(c.queryByTestId("animate-end-field")).toBeNull();
    await expect(c.queryByTestId("animate-end-choose")).toBeNull();
  },
};
