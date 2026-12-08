import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { Copy, Download, ExternalLink, MoreHorizontal, Trash2 } from "lucide-react";
import { expect, fn, screen, userEvent, waitFor, within } from "storybook/test";
import { IconButton } from "../icon-button/icon-button";
import { cssContrast, LONG } from "../_story/helpers";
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

/** Regression: the highlighted item needs a visible 3:1 indicator in both themes, not just a tint. */
export const FocusIndicator: Story = {
  play: async ({ canvasElement }) => {
    within(canvasElement).getByRole("button", { name: "More actions" }).focus();
    await userEvent.keyboard("{Enter}");
    const menu = await screen.findByRole("menu");
    await waitFor(() => expect(menu.querySelector("[data-highlighted]")).not.toBeNull());
    await userEvent.keyboard("{ArrowDown}");
    const item = menu.querySelector<HTMLElement>("[data-highlighted]")!;
    const s = getComputedStyle(item);
    await expect(s.outlineStyle).toBe("solid");
    await expect(s.outlineWidth).toBe("2px");
    await expect(cssContrast(s.outlineColor, getComputedStyle(menu).backgroundColor)).toBeGreaterThanOrEqual(3);
    await userEvent.keyboard("{Escape}");
  },
};

/** Regression: a long unbroken label must not push the menu off-screen; it truncates instead. */
export const LongLabel: Story = {
  args: { items: [{ id: "long", label: LONG, icon: Copy, testId: "long-item" }, ...ITEMS.slice(1, 3)] },
  play: async ({ canvasElement }) => {
    await userEvent.click(within(canvasElement).getByRole("button", { name: "More actions" }));
    const menu = await screen.findByRole("menu");
    const r = menu.getBoundingClientRect();
    await expect(r.width).toBeLessThanOrEqual(320);
    await expect(r.left).toBeGreaterThanOrEqual(0);
    await expect(r.right).toBeLessThanOrEqual(window.innerWidth);
    const label = within(screen.getByTestId("long-item")).getByText(LONG);
    await expect(label.scrollWidth).toBeGreaterThan(label.clientWidth); // truncated with an ellipsis
    await userEvent.keyboard("{Escape}");
  },
};
