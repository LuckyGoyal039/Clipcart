import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { expect, within } from "storybook/test";
import { Row } from "../_story/helpers";
import { Kbd } from "./kbd";

const meta = { title: "Actions/Kbd", component: Kbd, args: { children: "Esc" } } satisfies Meta<typeof Kbd>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Playground: Story = {};

export const Matrix: Story = {
  render: () => (
    <Row>
      <Kbd>K</Kbd>
      <Kbd keys={["Ctrl", "Enter"]} testId="chord" />
      <span className="text-body text-muted">
        Press <Kbd keys={["Ctrl", "Enter"]} /> to generate
      </span>
    </Row>
  ),
  play: async ({ canvasElement }) => {
    const chord = within(canvasElement).getByTestId("chord");
    await expect(chord.tagName).toBe("KBD");
    await expect(chord.querySelectorAll("kbd")).toHaveLength(2);
  },
};
