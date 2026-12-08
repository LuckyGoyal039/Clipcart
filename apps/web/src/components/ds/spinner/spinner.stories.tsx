import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { expect, within } from "storybook/test";
import { Row } from "../_story/helpers";
import { Spinner } from "./spinner";

const meta = { title: "Feedback/Spinner", component: Spinner, args: { label: "Loading generations" } } satisfies Meta<typeof Spinner>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Playground: Story = {};

export const Matrix: Story = {
  render: () => (
    <Row>
      {(["xs", "sm", "md", "lg"] as const).map((s) => (
        <Spinner key={s} size={s} label={`Loading ${s}`} />
      ))}
      <span className="inline-flex items-center gap-2 text-body text-muted">
        <Spinner label="" testId="decorative" /> Uploading…
      </span>
    </Row>
  ),
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(c.getByRole("status", { name: "Loading md" })).toBeInTheDocument();
    await expect(c.getByTestId("decorative")).toHaveAttribute("aria-hidden", "true");
  },
};
