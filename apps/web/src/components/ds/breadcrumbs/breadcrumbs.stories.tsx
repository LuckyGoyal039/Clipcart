import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { expect, within } from "storybook/test";
import { Breadcrumbs } from "./breadcrumbs";

const meta = {
  title: "Layout/Breadcrumbs",
  component: Breadcrumbs,
  args: { items: [{ label: "Gallery", href: "/gallery" }, { label: "Generation 42", href: "/generations/42" }, { label: "Image 3" }] },
} satisfies Meta<typeof Breadcrumbs>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Playground: Story = {
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(c.getByRole("navigation", { name: "Breadcrumb" })).toBeInTheDocument();
    await expect(c.getAllByRole("link")).toHaveLength(2);
    await expect(c.getByText("Image 3")).toHaveAttribute("aria-current", "page");
  },
};

export const Empty: Story = {
  args: { items: [], testId: "crumbs" },
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).queryByTestId("crumbs")).toBeNull();
  },
};
