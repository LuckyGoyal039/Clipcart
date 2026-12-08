import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { Sparkles } from "lucide-react";
import { expect, fn, userEvent, within } from "storybook/test";
import { TONES } from "../_internal/tone";
import { LONG, Row, Stack } from "../_story/helpers";
import { Badge, Chip, Tag } from "./badge";

const meta = { title: "Display/Badge", component: Badge, args: { children: "Running", tone: "info", dot: "pulse" } } satisfies Meta<typeof Badge>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Playground: Story = {};

export const Matrix: Story = {
  render: () => (
    <Stack>
      {(["sm", "md"] as const).map((size) => (
        <Row key={size} label={size}>
          {TONES.map((t) => (
            <Badge key={t} tone={t} size={size}>
              {t}
            </Badge>
          ))}
        </Row>
      ))}
      <Row label="tag">
        {TONES.map((t) => (
          <Tag key={t} tone={t} icon={Sparkles}>
            {t}
          </Tag>
        ))}
      </Row>
      <Row label="dot">
        <Badge tone="ok" dot>
          Done
        </Badge>
        <Badge tone="info" dot="pulse">
          Running
        </Badge>
      </Row>
    </Stack>
  ),
};

const onRemove = fn();
export const States: Story = {
  render: () => (
    <Stack>
      <Row label="chip">
        <Chip onRemove={onRemove} tone="accent">
          InstantID
        </Chip>
        <Chip>Not removable</Chip>
      </Row>
      <div className="w-48">
        <Badge tone="warn">{LONG}</Badge>
      </div>
    </Stack>
  ),
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await userEvent.click(c.getByRole("button", { name: "Remove InstantID" }));
    await expect(onRemove).toHaveBeenCalledTimes(1);
    await expect(c.queryAllByRole("button")).toHaveLength(1);
  },
};
