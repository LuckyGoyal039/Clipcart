import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { expect, screen, userEvent, waitFor, within } from "storybook/test";
import { Button } from "../button/button";
import { Row } from "../_story/helpers";
import { notify, Toaster } from "./toast";

function Demo() {
  return (
    <>
      <Row>
        <Button variant="secondary" onClick={() => notify.success("Ana is ready", { description: "4 photos uploaded." })}>
          Success
        </Button>
        <Button variant="secondary" onClick={() => notify.error("Sign-in failed", { description: "Check your password." })}>
          Error
        </Button>
        <Button variant="secondary" onClick={() => notify.info("Queued", { description: "Your run starts in a moment." })}>
          Info
        </Button>
        <Button variant="secondary" onClick={() => [1, 2, 3, 4, 5].forEach((n) => notify.message(`Toast ${n}`))}>
          Five at once
        </Button>
      </Row>
      <Toaster />
    </>
  );
}

const meta = { title: "Overlays/Toast", component: Demo } satisfies Meta<typeof Demo>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Playground: Story = {
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await userEvent.click(c.getByRole("button", { name: "Success" }));
    await waitFor(() => expect(screen.getByRole("listitem")).toHaveTextContent("Ana is ready4 photos uploaded."));
    // Sonner's region is a polite live region, so it is announced without moving focus.
    await expect(screen.getByRole("region", { name: /Notifications/ })).toBeInTheDocument();
    await expect(c.getByRole("button", { name: "Success" })).toHaveFocus();
    notify.dismiss();
    await waitFor(() => expect(screen.queryByText("Ana is ready")).toBeNull());
  },
};

export const Stacked: Story = {
  play: async ({ canvasElement }) => {
    await userEvent.click(within(canvasElement).getByRole("button", { name: "Five at once" }));
    await expect(await screen.findByText("Toast 5")).toBeInTheDocument();
    notify.dismiss();
  },
};
