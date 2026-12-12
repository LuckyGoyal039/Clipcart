import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { LogOut, Moon, UserRound } from "lucide-react";
import { expect, fn, screen, userEvent, waitFor, within } from "storybook/test";
import { samplePhoto } from "../_story/helpers";
import type { MenuItem } from "../dropdown-menu/dropdown-menu";
import { UserMenu } from "./user-menu";

const onTheme = fn();
const onSignOut = fn();
const ITEMS: MenuItem[] = [
  { id: "profile", label: "Profile", icon: UserRound, href: "/profile", testId: "menu-profile" },
  { id: "theme", label: "Switch to dark theme", icon: Moon, onSelect: onTheme, testId: "menu-theme" },
  { id: "s", type: "separator" },
  { id: "out", label: "Sign out", icon: LogOut, onSelect: onSignOut, testId: "menu-sign-out" },
];

const meta = {
  title: "Overlays/UserMenu",
  component: UserMenu,
  args: { name: "Ana Lopez", email: "ana@example.com", items: ITEMS, side: "bottom", align: "start", testId: "user-menu", slotProps: { name: { "data-testid": "user-name" } } },
  decorators: [(S) => <div style={{ width: 240 }}><S /></div>],
} satisfies Meta<typeof UserMenu>;
export default meta;
type Story = StoryObj<typeof meta>;

/** Name + email next to the initials; the menu opens with Profile, theme and Sign out. */
export const Default: Story = {
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(c.getByTestId("user-name")).toHaveTextContent("Ana Lopez");
    const trigger = c.getByTestId("user-menu");
    await userEvent.click(trigger);
    const menu = await screen.findByRole("menu");
    await expect(within(menu).getByRole("menuitem", { name: "Profile" })).toHaveAttribute("href", "/profile");
    await userEvent.click(within(menu).getByRole("menuitem", { name: "Switch to dark theme" }));
    await waitFor(() => expect(onTheme).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    await expect(trigger).toHaveFocus();
  },
};

export const WithPhoto: Story = { args: { image: samplePhoto(2, 96, 96) } };

/** The phone top bar: only the avatar, named "Account menu". */
export const Compact: Story = {
  args: { compact: true, align: "end" },
  play: async ({ canvasElement }) => {
    const trigger = within(canvasElement).getByRole("button", { name: "Account menu" });
    await userEvent.click(trigger);
    const menu = await screen.findByRole("menu");
    await userEvent.click(within(menu).getByRole("menuitem", { name: "Sign out" }));
    await waitFor(() => expect(onSignOut).toHaveBeenCalled());
  },
};

export const LongName: Story = { args: { name: "Maria Fernanda de la Concepción Rodríguez", email: "maria.fernanda.concepcion@example-company.com" } };

/** The same menu in the dark theme (every story also runs in dark through the toolbar). */
export const Dark: Story = { globals: { theme: "dark" } };
