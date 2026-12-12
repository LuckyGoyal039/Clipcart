import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { expect, screen, userEvent, waitFor, within } from "storybook/test";
import { ShareButton } from "./share-button";

const ID = "7f3c2a10-1b2c-4d5e-8f90-a1b2c3d4e5f6";
const URL_ = "https://clipcart.example/s/Zk3v9QpX2LmN8rT4yW6aBc";

/** Answers POST / DELETE .../share for one story; everything else goes to the real fetch. */
function stubShare() {
  return () => {
    const real = globalThis.fetch;
    globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/share") && init?.method === "POST") {
        return new Response(JSON.stringify({ shareUrl: URL_, sharedAt: "2026-12-12T10:00:00Z" }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (url.endsWith("/share") && init?.method === "DELETE") return new Response(null, { status: 204 });
      return real(input, init);
    };
    return () => {
      globalThis.fetch = real;
    };
  };
}

const meta = {
  title: "Share/ShareButton",
  component: ShareButton,
  args: { kind: "generation", id: ID, shareUrl: null },
  parameters: { layout: "centered" },
  beforeEach: stubShare(),
} satisfies Meta<typeof ShareButton>;
export default meta;
type Story = StoryObj<typeof meta>;

/** Not shared yet: the dialog explains who can see it, then makes the link. */
export const NotShared: Story = {
  play: async ({ canvasElement }) => {
    await userEvent.click(within(canvasElement).getByRole("button", { name: "Share" }));
    const dialog = await screen.findByRole("dialog", { name: "Share this image" });
    const d = within(dialog);
    await expect(d.queryByTestId("share-url")).toBeNull();
    await userEvent.click(d.getByRole("button", { name: "Create public link" }));
    await waitFor(() => expect(d.getByLabelText("Public link")).toHaveValue(URL_));
    await expect(d.getByRole("button", { name: "Stop sharing" })).toBeInTheDocument();
  },
};

/** Already shared (a video): the link, Copy, Open and Stop sharing; stopping goes back to the first state. */
export const Shared: Story = {
  args: { kind: "video", shareUrl: URL_ },
  play: async ({ canvasElement }) => {
    await userEvent.click(within(canvasElement).getByRole("button", { name: "Shared" }));
    const dialog = await screen.findByRole("dialog", { name: "Share this video" });
    const d = within(dialog);
    await expect(d.getByLabelText("Public link")).toHaveValue(URL_);
    await expect(d.getByRole("link", { name: "Open" })).toHaveAttribute("href", URL_);
    await userEvent.click(d.getByRole("button", { name: "Stop sharing" }));
    await waitFor(() => expect(d.getByRole("button", { name: "Create public link" })).toBeInTheDocument());
  },
};
