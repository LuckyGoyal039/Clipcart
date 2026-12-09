import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { useState } from "react";
import { expect, fn, userEvent, waitFor, within } from "storybook/test";
import { samplePhoto, Stack } from "../_story/helpers";
import { Dropzone, UploadGrid, type UploadItem } from "./dropzone";

const onFiles = fn();
const meta = {
  title: "Inputs/Dropzone",
  component: Dropzone,
  args: {
    label: "Add photos of one person",
    hint: "JPEG, PNG or HEIC. Drop, click, or paste.",
    accept: ["image/jpeg", "image/png", ".heic"],
    maxSizeBytes: 1024 * 1024,
    maxFiles: 4,
    onFiles,
    inputTestId: "photo-input",
  },
} satisfies Meta<typeof Dropzone>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Playground: Story = {};

const file = (name: string, type: string, size = 100) => new File([new Uint8Array(size)], name, { type });

export const Keyboard: Story = {
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    const zone = c.getByRole("button", { name: "Add photos of one person" });
    const input = c.getByTestId("photo-input") as HTMLInputElement;
    await expect(input.type).toBe("file");
    let opened = 0;
    const spy = (e: Event) => {
      opened++;
      e.preventDefault(); // don't open the OS picker during the test
    };
    input.addEventListener("click", spy);
    await userEvent.tab();
    await expect(zone).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    await userEvent.keyboard(" ");
    await expect(opened).toBe(2);
    input.removeEventListener("click", spy);
    // setInputFiles-style upload through the native input, with one rejection announced.
    await userEvent.upload(input, [file("a.jpg", "image/jpeg"), file("b.gif", "image/gif"), file("c.jpg", "image/jpeg", 2 * 1024 * 1024)], { applyAccept: false });
    await expect(onFiles).toHaveBeenCalled();
    const [accepted, rejected] = onFiles.mock.lastCall!;
    await expect(accepted.map((f: File) => f.name)).toEqual(["a.jpg"]);
    await expect(rejected).toHaveLength(2);
    await waitFor(() => expect(c.getByRole("status")).toHaveTextContent(/1 file added\. 2 not added: b\.gif: this file type is not supported; c\.jpg: larger than 1\.0 MB/));
    // Regression: the same rejection twice must change the live region again (else it is not re-announced).
    const region = c.getByRole("status");
    let mutations = 0;
    const obs = new MutationObserver((m) => (mutations += m.length));
    obs.observe(region, { childList: true, subtree: true, characterData: true });
    await userEvent.upload(input, [file("b.gif", "image/gif")], { applyAccept: false });
    await userEvent.upload(input, [file("b.gif", "image/gif")], { applyAccept: false });
    await waitFor(() => expect(mutations).toBeGreaterThanOrEqual(2));
    obs.disconnect();
    await expect(region).toHaveTextContent("1 not added: b.gif: this file type is not supported.");
  },
};

function WithGrid() {
  const [items, setItems] = useState<UploadItem[]>([
    { key: "1", name: "front.jpg", previewUrl: samplePhoto(0, 128, 128), status: "done" },
    { key: "2", name: "side.jpg", previewUrl: samplePhoto(1, 128, 128), status: "uploading", progress: 45 },
    { key: "3", name: "a-very-long-file-name-from-a-phone-IMG_20261208_101112.heic", previewUrl: null, status: "queued" },
    { key: "4", name: "blurry.png", previewUrl: samplePhoto(3, 128, 128), status: "error", error: "No face found in this photo" },
    { key: "5", name: "resizing.png", previewUrl: samplePhoto(4, 128, 128), status: "preparing" },
    { key: "6", name: "ready.png", previewUrl: samplePhoto(5, 128, 128), status: "ready", note: "Ready · 312 KB", removable: true },
  ]);
  return (
    <Stack>
      <Dropzone label="Add more photos" onFiles={() => {}} count={items.length} maxFiles={6} />
      <UploadGrid
        items={items}
        onRemove={(k) => setItems((xs) => xs.filter((x) => x.key !== k))}
        onRetry={(k) => setItems((xs) => xs.map((x) => (x.key === k ? { ...x, status: "uploading", progress: 0, error: undefined } : x)))}
        testId="grid"
      />
    </Stack>
  );
}

export const Upload: Story = {
  render: () => <WithGrid />,
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(c.getByRole("progressbar", { name: "Uploading side.jpg" })).toHaveAttribute("aria-valuenow", "45");
    await userEvent.click(c.getByRole("button", { name: "Retry blurry.png" }));
    await expect(c.getByRole("progressbar", { name: "Uploading blurry.png" })).toBeInTheDocument();
    await userEvent.click(c.getByRole("button", { name: "Remove front.jpg" }));
    await expect(within(c.getByTestId("grid")).getAllByRole("listitem")).toHaveLength(5);
    await expect(c.getByText("Ready · 312 KB")).toBeInTheDocument();
    await expect(c.getByText("Preparing")).toBeInTheDocument();
  },
};

export const Disabled: Story = {
  args: { disabled: true },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(c.getByRole("button", { name: "Add photos of one person" })).toBeDisabled();
    await expect(c.getByTestId("photo-input")).toBeDisabled();
  },
};
