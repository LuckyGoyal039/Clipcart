import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { ImagePlus, Users } from "lucide-react";
import { expect, fn, userEvent, within } from "storybook/test";
import { LinkButton } from "../link-button/link-button";
import { EmptyState } from "./empty-state";

const pick = fn();
const meta = {
  title: "Data/EmptyState",
  component: EmptyState,
  args: {
    icon: Users,
    title: "No characters yet",
    body: "Upload a few photos of one person to create your first character.",
    action: <LinkButton href="/characters/new">Create your first character</LinkButton>,
  },
} satisfies Meta<typeof EmptyState>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Playground: Story = {};

export const WithSuggestions: Story = {
  args: {
    icon: ImagePlus,
    title: "Nothing generated yet",
    body: "Try one of these:",
    action: undefined,
    size: "sm",
    suggestions: ["studio portrait, soft window light", "hiking in the Swiss Alps at golden hour"].map((label) => ({ label, onClick: () => pick(label) })),
  },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await userEvent.click(c.getByRole("button", { name: /Swiss Alps/ }));
    await expect(pick).toHaveBeenCalledWith("hiking in the Swiss Alps at golden hour");
    await expect(c.getByRole("heading", { name: "Nothing generated yet" })).toBeInTheDocument();
  },
};
