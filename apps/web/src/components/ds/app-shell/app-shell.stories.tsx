import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { Link2, LogOut } from "lucide-react";
import { expect, screen, userEvent, waitFor, within } from "storybook/test";
import { APP_NAV } from "@/lib/ui-config/nav";
import { Avatar } from "../avatar/avatar";
import { Badge } from "../badge/badge";
import { Button } from "../button/button";
import { IconButton } from "../icon-button/icon-button";
import { PageHeader } from "../page-header/page-header";
import { ThemeToggle } from "../theme-toggle/theme-toggle";
import { AppShell } from "./app-shell";

const brand = (
  <span className="flex items-center gap-2 text-base font-semibold tracking-tight">
    <span aria-hidden className="h-6 w-6 rounded-lg bg-accent" />
    ClipCart
  </span>
);
const user = (
  <div className="flex items-center gap-2">
    <Avatar name="Ana Lopez" size="sm" decorative />
    <p className="min-w-0 flex-1 truncate text-sm font-medium" data-testid="user-name">
      Ana Lopez
    </p>
    <ThemeToggle />
    <IconButton icon={LogOut} label="Sign out" />
  </div>
);

const meta = {
  title: "Layout/AppShell",
  component: AppShell,
  parameters: { layout: "fullscreen", nextjs: { appDirectory: true, navigation: { pathname: "/generations/42" } } },
  args: {
    nav: APP_NAV,
    brand,
    user,
    mobileActions: <ThemeToggle testId="theme-toggle-mobile" />,
    children: <PageHeader title="Generation 42" subtitle="4 images · InstantID" />,
  },
} satisfies Meta<typeof AppShell>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Desktop: Story = {
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    const nav = c.getAllByRole("navigation", { name: "Main" })[0];
    // /generations/42 lights up Gallery (nav config matcher).
    await expect(within(nav).getByRole("link", { name: "Gallery" })).toHaveAttribute("aria-current", "page");
    await expect(within(nav).getByRole("link", { name: "Characters" })).not.toHaveAttribute("aria-current");
    // Skip link is the first Tab stop and targets <main>.
    await userEvent.tab();
    await expect(c.getByRole("link", { name: "Skip to content" })).toHaveFocus();
    await expect(c.getByRole("main")).toHaveAttribute("id", "main");
  },
};

export const Mobile: Story = {
  globals: { viewport: { value: "mobile1", isRotated: false } },
  args: { pathname: "/characters/abc" },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    // The mobile theme toggle sits in the top bar, outside the drawer.
    await expect(c.getByTestId("theme-toggle-mobile")).toBeInTheDocument();
    const menu = c.getByRole("button", { name: "Open menu" });
    await userEvent.click(menu);
    const drawer = await screen.findByRole("dialog", { name: "Menu" });
    await expect(within(drawer).getByRole("link", { name: "Characters" })).toHaveAttribute("aria-current", "page");
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await expect(menu).toHaveFocus();
  },
};

/** The slots later tracks plug into: an action under the nav (Connect Google) and a live status (GPU worker). */
export const WithSlots: Story = {
  args: {
    navFooter: (
      <Button variant="ghost" size="sm" fullWidth leadingIcon={Link2} className="justify-start" testId="nav-connect-google">
        Connect Google
      </Button>
    ),
    status: (
      <Badge tone="ok" dot="pulse" testId="worker-status">
        GPU worker online
      </Badge>
    ),
  },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(c.getByTestId("nav-connect-google")).toHaveTextContent("Connect Google");
    await expect(c.getByTestId("worker-status")).toHaveTextContent("GPU worker online");
  },
};

export const WithSlotsMobile: Story = {
  ...WithSlots,
  globals: { viewport: { value: "mobile1", isRotated: false } },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await userEvent.click(c.getByRole("button", { name: "Open menu" }));
    const drawer = await screen.findByRole("dialog", { name: "Menu" });
    await expect(within(drawer).getByText("GPU worker online")).toBeInTheDocument();
    await expect(within(drawer).getByRole("button", { name: "Connect Google" })).toBeInTheDocument();
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  },
};
