import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { Cloud, Cpu, Database, HardDrive, Monitor } from "lucide-react";
import { expect, within } from "storybook/test";
import { LONG } from "../_story/helpers";
import { FlowDiagram, type FlowStep } from "./flow-diagram";

const STEPS: FlowStep[] = [
  { id: "browser", title: "Browser", detail: "Uploads files and polls the status.", icon: Monitor },
  { id: "web", title: "Web app", detail: "Checks limits and writes a job.", icon: Cloud },
  { id: "queue", title: "Jobs table", detail: "The queue is a table.", icon: Database },
  { id: "workers", title: "Workers", detail: "Wake on demand, then stop.", icon: Cpu, tags: ["GPU", "CPU"] },
  { id: "storage", title: "Object storage", detail: "Private bucket, signed links.", icon: HardDrive },
];

const meta = {
  title: "Display/FlowDiagram",
  component: FlowDiagram,
  args: { label: "How a request flows", steps: STEPS, returnNote: "The finished file goes back to the browser.", testId: "flow" },
} satisfies Meta<typeof FlowDiagram>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Wide: Story = {
  decorators: [(S) => <div style={{ width: 1100 }}>{S()}</div>],
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    const list = c.getByRole("list", { name: "How a request flows" });
    const items = within(list).getAllByRole("listitem");
    await expect(items).toHaveLength(5);
    await expect(items[0]).toHaveAccessibleName("Browser");
    await expect(items[3]).toHaveAccessibleName("Workers");
    await expect(within(items[3]).getByText("GPU")).toBeInTheDocument();
    // Wide container: one row (every box starts at the same height).
    const tops = items.map((li) => Math.round(li.getBoundingClientRect().top));
    await expect(new Set(tops).size).toBe(1);
    await expect(c.getByText("The finished file goes back to the browser.")).toBeInTheDocument();
  },
};

/** A phone-width column: the boxes stack with down arrows. */
export const Narrow: Story = {
  decorators: [(S) => <div style={{ width: 340 }}>{S()}</div>],
  play: async ({ canvasElement }) => {
    const items = within(canvasElement).getAllByRole("listitem");
    const tops = items.map((li) => li.getBoundingClientRect().top);
    for (let i = 1; i < tops.length; i++) await expect(tops[i]).toBeGreaterThan(tops[i - 1]);
    const box = canvasElement.querySelector("[data-testid='flow']") as HTMLElement;
    await expect(box.scrollWidth).toBeLessThanOrEqual(box.clientWidth + 1);
  },
};

export const NumberedNoIcons: Story = {
  args: { steps: STEPS.map((s) => ({ ...s, icon: undefined })), returnNote: undefined },
};

export const LongText: Story = {
  args: { steps: [{ id: "a", title: LONG, detail: LONG }, ...STEPS.slice(1)] },
  decorators: [(S) => <div style={{ width: 340 }}>{S()}</div>],
};
