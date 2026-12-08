import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { expect, userEvent, within } from "storybook/test";
import { Stack } from "../_story/helpers";
import { Tabs, type TabItem } from "./tabs";

const ITEMS: TabItem[] = [
  { value: "images", label: "Images", content: <p className="text-body">4 images</p>, testId: "tab-images" },
  { value: "settings", label: "Settings", content: <p className="text-body">Steps 30 · CFG 5.0</p>, testId: "tab-settings" },
  { value: "log", label: "Log", content: <p className="text-body">No errors</p>, disabled: true },
  { value: "json", label: "Raw JSON", content: <pre className="text-caption">{"{}"}</pre> },
];

const meta = { title: "Layout/Tabs", component: Tabs, args: { label: "Generation details", items: ITEMS } } satisfies Meta<typeof Tabs>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Playground: Story = {};

export const Matrix: Story = {
  render: (args) => (
    <Stack gap="gap-8">
      <Tabs {...args} label="Underline tabs" />
      <Tabs {...args} label="Pill tabs" variant="pill" />
    </Stack>
  ),
};

export const Keyboard: Story = {
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await userEvent.tab();
    await expect(c.getByTestId("tab-images")).toHaveFocus();
    await expect(c.getByRole("tablist", { name: "Generation details" })).toBeInTheDocument();
    await userEvent.keyboard("{ArrowRight}");
    await expect(c.getByTestId("tab-settings")).toHaveFocus();
    await expect(c.getByTestId("tab-settings")).toHaveAttribute("aria-selected", "true");
    await expect(c.getByRole("tabpanel")).toHaveTextContent("Steps 30");
    // The disabled tab is skipped.
    await userEvent.keyboard("{ArrowRight}");
    await expect(c.getByRole("tab", { name: "Raw JSON" })).toHaveFocus();
    await userEvent.tab();
    await expect(c.getByRole("tabpanel")).toHaveFocus();
  },
};
