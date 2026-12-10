import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { useState } from "react";
import { expect, fn, userEvent, waitFor, within } from "storybook/test";
import { Button } from "@/components/ds/button/button";
import { posterUrl } from "./__fixtures__/videos";
import { EndFramePicker, type EndFrameChoice, type EndFramePickerProps, type EndPickerTab } from "./end-frame-picker";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const PHOTOS: EndFrameChoice[] = [1, 2, 3].map((n) => ({ kind: "character_photo", photoId: id(n), thumbnailUrl: posterUrl, label: `Photo ${n}` }));
const IMAGES: EndFrameChoice[] = [11, 12, 13, 14].map((n) => ({ kind: "generation_image", imageId: id(n), thumbnailUrl: posterUrl, label: `Image ${n}` }));

/** Opened from a trigger button, like the animate form does. */
function Harness(props: Partial<EndFramePickerProps>) {
  const [open, setOpen] = useState(props.open ?? false);
  const [tab, setTab] = useState<EndPickerTab>(props.tab ?? "photos");
  return (
    <>
      <Button onClick={() => setOpen(true)} testId="open-picker">
        Choose end frame
      </Button>
      <EndFramePicker
        items={tab === "photos" ? PHOTOS : IMAGES}
        loading={false}
        error={null}
        onRetry={fn()}
        hasMore={false}
        onLoadMore={fn()}
        value={null}
        onPick={fn()}
        {...props}
        open={open}
        onOpenChange={setOpen}
        tab={tab}
        onTabChange={(t) => {
          setTab(t);
          props.onTabChange?.(t);
        }}
      />
    </>
  );
}

const meta = {
  title: "Video/EndFramePicker",
  component: Harness,
  args: { onPick: fn(), onTabChange: fn(), onRetry: fn(), onLoadMore: fn() },
} satisfies Meta<typeof Harness>;
export default meta;
type Story = StoryObj<typeof meta>;

const body = () => within(document.body);

export const PhotosByDefault: Story = {
  play: async ({ canvasElement, args }) => {
    await userEvent.click(within(canvasElement).getByTestId("open-picker"));
    const dialog = await body().findByRole("dialog", { name: "Choose the end frame" });
    const d = within(dialog);
    await expect(d.getByTestId("end-picker-tab-photos")).toHaveAttribute("aria-checked", "true");
    await expect(d.getAllByTestId("end-picker-item")).toHaveLength(3);
    await userEvent.click(d.getByTestId("end-picker-tab-generated"));
    await expect(args.onTabChange).toHaveBeenCalledWith("generated");
    await expect(d.getAllByTestId("end-picker-item")).toHaveLength(4);
  },
};

export const PickingCloses: Story = {
  args: { tab: "generated" },
  play: async ({ canvasElement, args }) => {
    await userEvent.click(within(canvasElement).getByTestId("open-picker"));
    const dialog = await body().findByRole("dialog");
    const second = within(dialog).getAllByTestId("end-picker-item")[1];
    await expect(second).toHaveAttribute("data-kind", "generation_image");
    await expect(second).toHaveAttribute("data-id", IMAGES[1].kind === "generation_image" ? IMAGES[1].imageId : "");
    await userEvent.click(second);
    await expect(args.onPick).toHaveBeenCalledWith(IMAGES[1]);
    await waitFor(() => expect(body().queryByRole("dialog")).toBeNull());
    await expect(within(canvasElement).getByTestId("open-picker")).toHaveFocus();
  },
};

export const ExcludesTheStartImage: Story = {
  args: { excludeId: id(2), value: PHOTOS[0] },
  play: async ({ canvasElement }) => {
    await userEvent.click(within(canvasElement).getByTestId("open-picker"));
    const items = within(await body().findByRole("dialog")).getAllByTestId("end-picker-item");
    await expect(items.map((i) => i.getAttribute("data-id"))).toEqual([id(1), id(3)]);
    await expect(items[0]).toHaveAttribute("aria-pressed", "true");
    await expect(items[1]).toHaveAttribute("aria-pressed", "false");
  },
};

export const Loading: Story = {
  args: { open: true, loading: true },
  play: async () => {
    const list = await body().findByTestId("end-picker-list");
    await expect(list).toHaveAttribute("aria-busy", "true");
    await expect(within(list).queryAllByTestId("end-picker-item")).toHaveLength(0);
  },
};

export const Empty: Story = {
  args: { open: true, items: [] },
  play: async () => {
    await expect(await body().findByTestId("end-picker-empty")).toHaveTextContent("No other accepted photos or generated images of this character yet.");
    await expect(body().queryByTestId("end-picker-more")).toBeNull();
  },
};

export const ErrorAndRetry: Story = {
  args: { open: true, error: "Network error" },
  play: async ({ args }) => {
    const err = await body().findByTestId("end-picker-error");
    await expect(err).toHaveTextContent("Network error");
    await userEvent.click(within(err).getByRole("button", { name: "Try again" }));
    await expect(args.onRetry).toHaveBeenCalledTimes(1);
  },
};

export const LoadMoreAndEsc: Story = {
  args: { hasMore: true },
  play: async ({ canvasElement, args }) => {
    const trigger = within(canvasElement).getByTestId("open-picker");
    await userEvent.click(trigger);
    const more = await body().findByTestId("end-picker-more");
    await userEvent.click(within(more).getByRole("button", { name: "Load more" }));
    await expect(args.onLoadMore).toHaveBeenCalledTimes(1);
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(body().queryByRole("dialog")).toBeNull());
    await expect(trigger).toHaveFocus();
  },
};
