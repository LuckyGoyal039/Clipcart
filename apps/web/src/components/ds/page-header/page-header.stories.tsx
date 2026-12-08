import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { Plus } from "lucide-react";
import { expect, within } from "storybook/test";
import { ImageFrame } from "../image-frame/image-frame";
import { LinkButton } from "../link-button/link-button";
import { LONG, samplePhoto } from "../_story/helpers";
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

/** A character page: cover photo before the title, a badge row under it; the h1 carries a test id. */
export const WithLeading: Story = {
  args: {
    title: "Asha",
    leading: <ImageFrame src={samplePhoto(2, 128, 128)} alt="" className="h-16 w-16" />,
    meta: <span className="text-caption text-muted">5 photos · Ready to generate</span>,
    slotProps: { title: { "data-testid": "character-name" } },
  },
  play: async ({ canvasElement }) => {
    const h1 = within(canvasElement).getByTestId("character-name");
    await expect(h1.tagName).toBe("H1");
    // The cover photo is the first image in the h1's grandparent (an e2e locator relies on it).
    await expect(h1.parentElement!.parentElement!.querySelector("img")).toBeInTheDocument();
  },
};
