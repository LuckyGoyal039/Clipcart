import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import Link from "next/link";
import { expect, userEvent, within } from "storybook/test";
import { Button } from "../button/button";
import { LONG, Stack, subtleToMutedOnHover } from "../_story/helpers";
import { Card, CardFooter, CardHeader } from "./card";

const meta = {
  title: "Display/Card",
  component: Card,
  args: { children: <p className="text-body text-muted">4 images · InstantID · 1024×1024</p> },
} satisfies Meta<typeof Card>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Playground: Story = {};

export const Matrix: Story = {
  render: () => (
    <div className="grid max-w-3xl grid-cols-2 gap-4">
      {(["default", "raised", "sunken", "dashed"] as const).map((v) => (
        <Card key={v} variant={v}>
          <CardHeader title={v} description="A card variant" />
        </Card>
      ))}
      <Card>
        <CardHeader title="With footer" description="Header, body and footer slots" actions={<Button size="sm" variant="ghost">Edit</Button>} />
        <p className="break-words text-body">{LONG}</p>
        <CardFooter>
          <Button size="sm" variant="secondary">
            Cancel
          </Button>
          <Button size="sm">Save</Button>
        </CardFooter>
      </Card>
    </div>
  ),
};

export const Interactive: Story = {
  render: () => (
    <Stack>
      <Card asChild interactive testId="link-card">
        <Link href="/characters/ana">
          <h3 className="text-h3">Ana</h3>
          <p className="text-caption text-subtle" data-testid="card-meta">
            12 photos · updated 2 days ago
          </p>
        </Link>
      </Card>
    </Stack>
  ),
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    const card = c.getByTestId("link-card");
    await expect(card.tagName).toBe("A");
    await expect(card).toHaveAttribute("href", "/characters/ana");
    await userEvent.tab();
    await expect(card).toHaveFocus();
    // On hover, small subtle text switches to muted (subtle is not AA on surface-hover). user-event
    // hovers are synthetic and never trigger CSS :hover, so assert the shipped rule instead.
    await expect(card.className).toContain("hover:[&_.text-subtle]:text-muted");
    const rule = subtleToMutedOnHover("hover:[&_.text-subtle]:text-muted");
    await expect(rule, "hover rule for .text-subtle").toBeDefined();
  },
};
