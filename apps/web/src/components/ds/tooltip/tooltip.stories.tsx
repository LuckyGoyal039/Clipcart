import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { Info, Trash2 } from "lucide-react";
import { expect, screen, userEvent, waitFor, within } from "storybook/test";
import { Button } from "../button/button";
import { IconButton } from "../icon-button/icon-button";
import { Row } from "../_story/helpers";
import { Tooltip } from "./tooltip";

const meta = {
  title: "Overlays/Tooltip",
  component: Tooltip,
  args: { content: "Same seed + same settings = same image", children: <Button variant="secondary">Seed</Button> },
  parameters: { layout: "centered" },
} satisfies Meta<typeof Tooltip>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Playground: Story = {};

export const Matrix: Story = {
  args: { content: "", children: <span /> },
  render: () => (
    <Row>
      {(["top", "right", "bottom", "left"] as const).map((s) => (
        <Tooltip key={s} side={s} content={`On the ${s}`} defaultOpen={s === "top"}>
          <Button variant="outline" size="sm">
            {s}
          </Button>
        </Tooltip>
      ))}
      <Tooltip content="Delete this generation">
        <IconButton icon={Trash2} label="Delete" />
      </Tooltip>
    </Row>
  ),
};

export const Keyboard: Story = {
  args: { content: "Face match (ArcFace) 0.62", testId: "tip", children: <IconButton icon={Info} label="About the score" /> },
  play: async ({ canvasElement }) => {
    const trigger = within(canvasElement).getByRole("button", { name: "About the score" });
    await userEvent.tab();
    await expect(trigger).toHaveFocus();
    await waitFor(() => expect(screen.getByTestId("tip")).toBeVisible());
    await expect(trigger).toHaveAccessibleDescription(/Face match \(ArcFace\) 0.62/);
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByTestId("tip")).toBeNull());
    await expect(trigger).toHaveFocus();
  },
};

/** Regression: a caller's className beats the component's token utilities (z-tooltip → z-popover). */
export const ClassNameWins: Story = {
  args: { content: "Raised less", defaultOpen: true, className: "z-popover", testId: "tip-z", children: <Button variant="secondary">Hover me</Button> },
  play: async () => {
    const tip = await screen.findByTestId("tip-z");
    await expect(getComputedStyle(tip).zIndex).toBe("70");
    await expect(tip.className).not.toMatch(/\bz-tooltip\b/);
  },
};
