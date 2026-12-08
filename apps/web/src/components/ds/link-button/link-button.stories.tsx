import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { ArrowRight, ExternalLink } from "lucide-react";
import { expect, within } from "storybook/test";
import { Row } from "../_story/helpers";
import { LinkButton } from "./link-button";

const meta = {
  title: "Actions/LinkButton",
  component: LinkButton,
  args: { href: "/generations/42", children: "Open details", trailingIcon: ArrowRight },
} satisfies Meta<typeof LinkButton>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Playground: Story = {};

export const Matrix: Story = {
  render: (args) => (
    <Row>
      <LinkButton {...args} variant="primary">
        Primary
      </LinkButton>
      <LinkButton {...args} variant="secondary">
        Secondary
      </LinkButton>
      <LinkButton {...args} variant="ghost" size="sm">
        Ghost
      </LinkButton>
      <LinkButton href="https://example.com/full.png" external variant="outline" leadingIcon={ExternalLink} testId="full-size">
        Full size
      </LinkButton>
    </Row>
  ),
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    const ext = c.getByTestId("full-size");
    await expect(ext.tagName).toBe("A");
    await expect(ext).toHaveAttribute("target", "_blank");
    await expect(ext).toHaveAttribute("rel", "noopener noreferrer");
    await expect(ext).toHaveAccessibleName("Full size (opens in a new tab)");
    await expect(c.getByRole("link", { name: "Primary" })).toHaveAttribute("href", "/generations/42");
  },
};
