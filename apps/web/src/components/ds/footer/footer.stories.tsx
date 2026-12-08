import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { expect, within } from "storybook/test";
import { Footer } from "./footer";

const meta = {
  title: "Layout/Footer",
  component: Footer,
  args: {
    brand: <span className="font-semibold text-fg">ClipCart</span>,
    links: [
      { label: "Benchmark", href: "/bench" },
      { label: "How it works", href: "/#how" },
      { label: "GitHub", href: "https://github.com", external: true },
    ],
    note: "Faces stay yours. Delete them any time.",
  },
} satisfies Meta<typeof Footer>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Playground: Story = {
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(c.getByRole("contentinfo")).toBeInTheDocument();
    const gh = c.getByRole("link", { name: /GitHub/ });
    await expect(gh).toHaveAttribute("rel", "noopener noreferrer");
    await expect(gh).toHaveAccessibleName("GitHub (opens in a new tab)");
  },
};
