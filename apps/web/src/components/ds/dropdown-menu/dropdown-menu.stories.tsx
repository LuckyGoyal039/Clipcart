import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { Copy, Download, ExternalLink, MoreHorizontal, Trash2 } from "lucide-react";
import { expect, fn, screen, userEvent, waitFor, within } from "storybook/test";
import { IconButton } from "../icon-button/icon-button";
import { DropdownMenu, type MenuItem } from "./dropdown-menu";

const onCopy = fn();
const onDelete = fn();
const ITEMS: MenuItem[] = [
  { id: "l", type: "label", label: "Generation" },
  { id: "copy", label: "Copy prompt", icon: Copy, onSelect: onCopy, shortcut: "C", testId: "menu-copy" },
  { id: "dl", label: "Download", icon: Download, disabled: true },
  { id: "open", label: "Open details", icon: ExternalLink, href: "/generations/42" },
  { id: "s", type: "separator" },
  { id: "del", label: "Delete", icon: Trash2, tone: "danger", onSelect: onDelete },
];

const meta = {
  title: "Overlays/DropdownMenu",
  component: DropdownMenu,
  args: { trigger: <IconButton icon={MoreHorizontal} label="More actions" variant="outline" />, items: ITEMS },
  parameters: { layout: "centered" },
} satisfies Meta<typeof DropdownMenu>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Playground: Story = {};

export const Keyboard: Story = {
  play: async ({ canvasElement }) => {
    const trigger = within(canvasElement).getByRole("button", { name: "More actions" });
    await userEvent.tab();
    await userEvent.keyboard("{Enter}");
    const menu = await screen.findByRole("menu");
    await expect(within(menu).getByRole("menuitem", { name: "Download" })).toHaveAttribute("aria-disabled", "true");
    await expect(within(menu).getByRole("menuitem", { name: "Open details" })).toHaveAttribute("href", "/generations/42");
    await waitFor(() => expect(within(menu).getByRole("menuitem", { name: /Copy prompt/ })).toHaveFocus());
    await userEvent.keyboard("{Enter}");
    await waitFor(() => expect(onCopy).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    await waitFor(() => expect(trigger).toHaveFocus());
    await userEvent.keyboard("{Enter}");
    await screen.findByRole("menu");
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    await expect(trigger).toHaveFocus();
  },
};
