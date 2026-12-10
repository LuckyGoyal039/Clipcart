import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { useState } from "react";
import { expect, fn, userEvent, within } from "storybook/test";
import { VIDEO_CAMERAS, VIDEO_MOTIONS, type VideoCamera } from "@/lib/video-schemas";
import { CAMERA_HINT, CAMERA_LABEL } from "@/lib/video-types";
import { posterUrl } from "./__fixtures__/videos";
import { CameraPicker, UNSUPPORTED_CAMERA_TITLE, type CameraPickerProps } from "./camera-picker";

/** A controlled wrapper, so arrows and clicks really move the selection. */
function Controlled(props: Partial<CameraPickerProps> & { onChange?: (c: VideoCamera) => void }) {
  const [value, setValue] = useState<VideoCamera>(props.value ?? "auto");
  return (
    <div className="max-w-3xl">
      <CameraPicker
        supported={VIDEO_CAMERAS}
        previewSrc={posterUrl}
        intensity={50}
        {...props}
        value={value}
        onValueChange={(c) => {
          setValue(c);
          props.onChange?.(c);
        }}
      />
    </div>
  );
}

const meta = {
  title: "Video/CameraPicker",
  component: Controlled,
  args: { onChange: fn() },
} satisfies Meta<typeof Controlled>;
export default meta;
type Story = StoryObj<typeof meta>;

const radios = (el: HTMLElement) => within(el).getAllByRole("radio");

export const Default: Story = {
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    const all = radios(canvasElement);
    await expect(all).toHaveLength(18);
    for (const cam of VIDEO_CAMERAS) await expect(c.getByRole("radio", { name: CAMERA_LABEL[cam] })).toBeInTheDocument();
    await expect(c.getByTestId("animate-motion-auto")).toHaveAttribute("aria-checked", "true");
    await expect(all.filter((r) => r.getAttribute("tabindex") === "0")).toHaveLength(1);
    await expect(c.getByTestId("animate-camera-hint")).toHaveTextContent(CAMERA_HINT.auto);
    await expect(c.getByRole("radiogroup", { name: "Camera" })).toHaveAccessibleDescription(CAMERA_HINT.auto);
  },
};

export const Keyboard: Story = {
  play: async ({ canvasElement, args }) => {
    const c = within(canvasElement);
    await userEvent.click(c.getByTestId("animate-motion-auto"));
    await userEvent.keyboard("{ArrowRight}");
    await expect(c.getByTestId("animate-motion-zoom_in")).toHaveAttribute("aria-checked", "true");
    await expect(c.getByTestId("animate-motion-zoom_in")).toHaveFocus();
    await userEvent.keyboard("{End}");
    await expect(c.getByTestId("animate-motion-handheld")).toHaveAttribute("aria-checked", "true");
    await expect(c.getByTestId("animate-motion-handheld")).toHaveFocus();
    await userEvent.keyboard("{Home}");
    await expect(c.getByTestId("animate-motion-auto")).toHaveFocus();
    await expect(args.onChange).toHaveBeenLastCalledWith("auto");
    await userEvent.click(c.getByTestId("animate-motion-dolly_in"));
    await expect(c.getByTestId("animate-camera-hint")).toHaveTextContent(CAMERA_HINT.dolly_in);
  },
};

export const LimitedByEngine: Story = {
  args: { supported: VIDEO_MOTIONS },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    const off = radios(canvasElement).filter((r) => (r as HTMLButtonElement).disabled);
    await expect(off).toHaveLength(13);
    for (const r of off) await expect(r).toHaveAttribute("title", UNSUPPORTED_CAMERA_TITLE);
    await userEvent.click(c.getByTestId("animate-motion-pan_right"));
    await userEvent.keyboard("{ArrowRight}");
    await expect(c.getByTestId("animate-motion-auto")).toHaveAttribute("aria-checked", "true"); // wrapped, skipping 13
    await userEvent.keyboard("{ArrowLeft}");
    await expect(c.getByTestId("animate-motion-pan_right")).toHaveFocus();
    await expect(c.getByTestId("animate-camera-hint")).toHaveTextContent("Greyed-out cameras are not available with the current video engine.");
  },
};

/** The checked tile's preview runs; the others are paused. Reduced motion: no animation at all. */
export const PreviewPlaysWhenChecked: Story = {
  tags: ["motion"],
  args: { value: "dolly_in" },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    const checkedImg = c.getByTestId("animate-motion-dolly_in").querySelector("img")!;
    const otherImg = c.getByTestId("animate-motion-tilt_up").querySelector("img")!;
    const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (reduced) {
      await expect(checkedImg.getAnimations()).toHaveLength(0);
      await expect(otherImg.getAnimations()).toHaveLength(0);
      return;
    }
    await expect(checkedImg.getAnimations()[0]?.playState).toBe("running");
    await expect(otherImg.getAnimations()[0]?.playState).toBe("paused");
  },
};

export const IntensityScalesPreview: Story = {
  args: { value: "dolly_in", intensity: 70 },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(c.getByTestId("animate-motion-dolly_in").style.getPropertyValue("--k")).toBe("1.4");
    await expect(c.getByTestId("animate-motion-zoom_in").style.getPropertyValue("--k")).toBe("");
  },
};

export const NoSource: Story = {
  args: { previewSrc: null },
  play: async ({ canvasElement }) => {
    await expect(canvasElement.querySelector("img")).toBeNull();
    await expect(within(canvasElement).getAllByTestId("camera-scene")).toHaveLength(18);
  },
};
