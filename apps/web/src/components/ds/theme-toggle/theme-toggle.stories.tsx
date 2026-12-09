import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { expect, userEvent, waitFor, within } from "storybook/test";
import { ThemeToggle } from "./theme-toggle";

const meta = { title: "Actions/ThemeToggle", component: ThemeToggle } satisfies Meta<typeof ThemeToggle>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Playground: Story = {};

export const Keyboard: Story = {
  play: async ({ canvasElement }) => {
    const html = document.documentElement;
    const startDark = html.classList.contains("dark");
    const btn = within(canvasElement).getByTestId("theme-toggle");
    await waitFor(() => expect(btn).toHaveAccessibleName(`Switch to ${startDark ? "light" : "dark"} theme`));
    await userEvent.tab();
    await expect(btn).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    await expect(html.classList.contains("dark")).toBe(!startDark);
    await waitFor(() => expect(btn).toHaveAccessibleName(`Switch to ${startDark ? "dark" : "light"} theme`));
    // Put the page back the way the toolbar had it.
    await userEvent.keyboard("{Enter}");
    await expect(html.classList.contains("dark")).toBe(startDark);
  },
};
