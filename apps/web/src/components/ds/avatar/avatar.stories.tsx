import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { expect, waitFor, within } from "storybook/test";
import { Row, samplePhoto, Stack } from "../_story/helpers";
import { Avatar, AvatarGroup, initials } from "./avatar";

const meta = { title: "Display/Avatar", component: Avatar, args: { name: "Ana Lopez", src: samplePhoto(1, 96, 96) } } satisfies Meta<typeof Avatar>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Playground: Story = {};

export const Matrix: Story = {
  render: () => (
    <Stack>
      <Row label="sizes">
        {(["xs", "sm", "md", "lg", "xl"] as const).map((s) => (
          <Avatar key={s} name="Ana Lopez" size={s} src={samplePhoto(2, 96, 96)} />
        ))}
      </Row>
      <Row label="fallback">
        <Avatar name="Ana Lopez" testId="no-src" />
        <Avatar name="madonna" />
        <Avatar name="" />
        <Avatar name="Broken Image" src="data:image/png;base64,AAAA" testId="broken" />
      </Row>
      <Row label="group">
        <AvatarGroup people={["Ana", "Ben Ito", "Cy", "Dee", "Eve", "Fin"].map((n, i) => ({ name: n, src: i % 2 ? samplePhoto(i, 64, 64) : null }))} testId="group" />
      </Row>
    </Stack>
  ),
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(c.getByTestId("no-src")).toHaveAccessibleName("Ana Lopez");
    await expect(c.getByTestId("no-src")).toHaveTextContent("AL");
    await waitFor(() => expect(c.getByTestId("broken")).toHaveTextContent("BI"));
    await expect(c.getByRole("img", { name: "and 2 more" })).toBeInTheDocument();
    await expect(c.getByRole("img", { name: "Unknown person" })).toHaveTextContent("?");
    await expect([initials("Ana Lopez"), initials("  "), initials("cher")]).toEqual(["AL", "?", "C"]);
  },
};
