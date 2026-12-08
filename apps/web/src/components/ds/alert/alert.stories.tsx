import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { expect, fn, userEvent, within } from "storybook/test";
import { Button } from "../button/button";
import { LONG, Stack } from "../_story/helpers";
import { Alert, Callout } from "./alert";

const onRetry = fn();
const meta = {
  title: "Feedback/Alert",
  component: Alert,
  args: { tone: "bad", title: "Generation failed", children: "The GPU worker timed out after 120 s." },
} satisfies Meta<typeof Alert>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Playground: Story = { args: { actions: <Button size="sm" variant="secondary" onClick={onRetry}>Retry</Button> } };

export const Matrix: Story = {
  render: () => (
    <Stack>
      {(["info", "ok", "warn", "bad", "neutral"] as const).map((t) => (
        <Alert key={t} tone={t} title={`${t} title`} testId={`alert-${t}`}>
          Body text for the {t} tone.
        </Alert>
      ))}
      <Callout tone="info" title="How we measure" testId="callout">
        ArcFace cosine similarity between each image and the reference photo.
      </Callout>
      <Alert tone="warn" title={LONG}>
        {LONG}
      </Alert>
    </Stack>
  ),
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(c.getByTestId("alert-bad")).toHaveAttribute("role", "alert");
    await expect(c.getByTestId("alert-info")).toHaveAttribute("role", "status");
    await expect(c.getByTestId("callout")).not.toHaveAttribute("role");
  },
};

export const WithRetry: Story = {
  args: { actions: <Button size="sm" variant="secondary" onClick={onRetry}>Retry</Button> },
  play: async ({ canvasElement }) => {
    await userEvent.click(within(canvasElement).getByRole("button", { name: "Retry" }));
    await expect(onRetry).toHaveBeenCalled();
  },
};
