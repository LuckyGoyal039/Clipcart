import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { Plus } from "lucide-react";
import { expect, within } from "storybook/test";
import { LinkButton } from "../link-button/link-button";
import { LONG } from "../_story/helpers";
import { PageHeader } from "./page-header";

const meta = {
  title: "Layout/PageHeader",
  component: PageHeader,
  args: {
    title: "Characters",
    subtitle: "Each character is one person, built from a few photos.",
    eyebrow: "Library",
    breadcrumbs: [{ label: "Home", href: "/" }, { label: "Characters" }],
    actions: <LinkButton href="/characters/new" leadingIcon={Plus}>New character</LinkButton>,
  },
} satisfies Meta<typeof PageHeader>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Playground: Story = {
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByRole("heading", { level: 1, name: "Characters" })).toBeInTheDocument();
  },
};

export const LongTitle: Story = { args: { title: LONG, breadcrumbs: undefined, eyebrow: undefined } };
